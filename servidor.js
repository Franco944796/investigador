import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Acceso } from "./src/acceso.js";
import { conectarPostgres, crearAlmacenMemoria, crearAlmacenSQL } from "./src/almacen.js";
import { crearApp } from "./src/app.js";
import {
  crearBuscador,
  crearBuscadorAcademico,
  crearBuscadorDeLibros,
  saldoDeOpenAlex,
  saldoDeTavily,
} from "./src/busqueda.js";
import { leerConfig } from "./src/config.js";
import { crearInvestigador } from "./src/investigador.js";
import { enlaceVivo, leerPagina } from "./src/lector.js";
import { crearLLM } from "./src/llm.js";
import { crearGeneradorAparte } from "./src/pdfAparte.js";

// Sin SECRETO_SESION se genera uno y se guarda: así las sesiones sobreviven a un reinicio.
function secretoDeSesion({ secreto, carpetaDatos }) {
  if (secreto) return secreto;
  const archivo = join(carpetaDatos, "secreto-sesion");
  try {
    return readFileSync(archivo, "utf8");
  } catch {
    const nuevo = randomBytes(32).toString("hex");
    mkdirSync(carpetaDatos, { recursive: true });
    writeFileSync(archivo, nuevo, { mode: 0o600 });
    return nuevo;
  }
}

const config = leerConfig();

let acceso;
try {
  acceso = new Acceso({
    codigos: config.acceso.codigos,
    limiteDiario: config.acceso.limiteDiario,
    secreto: secretoDeSesion(config.acceso),
    archivoUso: join(config.acceso.carpetaDatos, "uso.json"),
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const almacen = config.baseDeDatos
  ? crearAlmacenSQL(conectarPostgres(config.baseDeDatos))
  : crearAlmacenMemoria();
try {
  await almacen.preparar();
} catch (error) {
  console.error(`No se pudo preparar la base de datos: ${error.message}`);
  process.exit(1);
}

const llm = crearLLM(config.proveedores, { limiteMs: config.limiteLLMMs });
const buscar = crearBuscador({
  tavilyClave: config.tavilyClave,
  excluidos: config.dominiosExcluidos,
});
const buscarAcademico = crearBuscadorAcademico({ clave: config.openalexClave });
const buscarLibros = crearBuscadorDeLibros({
  claveOpenAlex: config.openalexClave,
  claveGoogleBooks: config.googleBooksClave,
});
const investigador = crearInvestigador({
  llm,
  buscar,
  buscarAcademico,
  buscarLibros,
  saldoAcademico: () => saldoDeOpenAlex(config.openalexClave),
  leerPagina,
  enlaceVivo,
  opciones: config.investigacion,
});

// Los saldos se consultan a los proveedores como mucho una vez por minuto.
let saldosGuardados = { hasta: 0, datos: {} };
async function saldos() {
  if (saldosGuardados.hasta > Date.now()) return saldosGuardados.datos;
  const [web, papers] = await Promise.all([
    saldoDeTavily(config.tavilyClave).catch(() => null),
    saldoDeOpenAlex(config.openalexClave).catch(() => null),
  ]);
  saldosGuardados = { hasta: Date.now() + 60000, datos: { web, papers } };
  return saldosGuardados.datos;
}

const generarPDF = crearGeneradorAparte({ memoriaMB: config.pdfMemoriaMB });
const app = crearApp({
  config,
  acceso,
  investigador,
  almacen,
  generarPDF,
  extraerTextoPDF: generarPDF.extraerTexto,
  saldos,
  anotar: console.log,
});

// Render duerme el servicio tras 15 minutos sin pedidos entrantes, aunque haya una
// investigación corriendo: mientras la haya, el servidor se pide a sí mismo por la URL pública.
if (config.urlPublica) {
  setInterval(
    async () => {
      if (!app.locals.hayTrabajo()) return;
      // El resultado queda en los registros: si Render duerme el servicio igual, se ve si la
      // visita salió y qué recibió.
      try {
        const respuesta = await fetch(`${config.urlPublica}/salud`, {
          signal: AbortSignal.timeout(60000),
        });
        await respuesta.arrayBuffer();
        console.log(`Visita propia: ${respuesta.status}`);
      } catch (error) {
        console.error(`Visita propia: falló (${error.cause?.code || error.message})`);
      }
    },
    10 * 60 * 1000,
  );
}

// Render avisa con SIGTERM antes de apagar el proceso (al dormirlo o al redesplegar): se guarda lo
// avanzado, para que al retomar no se repita lo de los últimos minutos.
process.on("SIGTERM", async () => {
  console.log(`Apagado pedido (SIGTERM)${app.locals.hayTrabajo() ? " con una tarea en curso" : ""}`);
  await Promise.race([app.locals.guardarEnCurso(), new Promise((listo) => setTimeout(listo, 10000))]);
  process.exit(0);
});

app.listen(config.puerto, config.host, () => {
  console.log(`Investigador en http://${config.host}:${config.puerto}`);
  console.log(
    almacen.tipo === "memoria"
      ? "Historial: en memoria (se pierde al reiniciar; falta DATABASE_URL)"
      : "Historial: Postgres",
  );
  for (const { urlBase, modelo } of config.proveedores) console.log(`Modelos: ${urlBase} (${modelo})`);
  if (!config.proveedores.length) {
    console.warn("Sin proveedores de modelos: cargá al menos una clave LLM_n_CLAVE en .env.");
  }
  console.log(`Búsqueda: ${config.tavilyClave ? "Tavily + DuckDuckGo" : "solo DuckDuckGo"}`);
  console.log(`Académico: OpenAlex ${config.openalexClave ? "con clave" : "sin clave (presupuesto compartido por IP)"}`);
  console.log(`Libros: OpenAlex${config.googleBooksClave ? " + Google Books" : " (sin clave de Google Books)"}`);
});
