import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { crearAlmacenMemoria } from "../src/almacen.js";
import { ErrorPDF } from "../src/pdfAparte.js";
import { cliente, crearAcceso, crearAlmacenPGlite, levantar, textoDe, ultimoTurno } from "./ayuda.js";
import { iniciarLLMSimulado } from "./simulados.js";

const ENTORNO = {
  CONSULTAS_INICIALES: "2",
  RESULTADOS_POR_CONSULTA: "4",
  ORIGENES_PERMITIDOS: "https://franco944796.github.io/",
};
const PAGES = "https://franco944796.github.io";
const cerrar = [];

let llmSimulado;
let base;

before(async () => {
  llmSimulado = await iniciarLLMSimulado();
  const levantado = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:1,beto:codigo-de-beto:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: llmSimulado.urlBase,
    entorno: ENTORNO,
  });
  cerrar.push(levantado.servidor);
  base = levantado.base;
});

after(() => {
  for (const servidor of cerrar) servidor.close();
  llmSimulado.cerrar();
});

test("sin sesión no se puede investigar y el código incorrecto se rechaza", async () => {
  const anonimo = cliente(base);
  assert.equal((await anonimo.investigar("algo")).status, 401);
  assert.equal((await anonimo.entrar("codigo-falso")).status, 401);
  const falso = { cabeceras: { Authorization: "Bearer YW5h.9999999999999.firma" } };
  assert.equal((await anonimo.pedir("/api/sesion", falso)).status, 401);
});

test("la sesión viaja como token en la cabecera, sin cookie", async () => {
  const ana = cliente(base);
  const respuesta = await ana.entrar("codigo-de-ana");
  assert.equal(respuesta.headers.get("set-cookie"), null);
  const { nombre, token } = await respuesta.json();
  assert.equal(nombre, "ana");
  assert.match(token, /^[\w-]+\.\d+\.[\w-]+$/);
  assert.equal((await ana.pedir("/api/sesion")).status, 200);
});

test("la API acepta pedidos desde GitHub Pages y no desde otros sitios", async () => {
  const anonimo = cliente(base);
  const previo = await anonimo.pedir("/api/investigar", {
    metodo: "OPTIONS",
    cabeceras: {
      Origin: PAGES,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization, content-type",
    },
  });
  assert.equal(previo.status, 204);
  assert.equal(previo.headers.get("access-control-allow-origin"), PAGES);
  assert.match(previo.headers.get("access-control-allow-headers"), /Authorization/);
  assert.match(previo.headers.get("access-control-allow-methods"), /DELETE/);

  const permitido = await anonimo.pedir("/api/sesion", { cabeceras: { Origin: PAGES } });
  assert.equal(permitido.headers.get("access-control-allow-origin"), PAGES);
  assert.match(permitido.headers.get("access-control-expose-headers"), /Content-Disposition/);
  assert.match(permitido.headers.get("vary"), /Origin/);

  const ajeno = await anonimo.pedir("/api/sesion", {
    cabeceras: { Origin: "https://otro.github.io" },
  });
  assert.equal(ajeno.headers.get("access-control-allow-origin"), null);
});

test("investigación en segundo plano, seguimiento, PDF, historial y límite diario", async () => {
  const ana = cliente(base);
  await ana.entrar("codigo-de-ana");

  const pedido = await ana.investigar("Tema de prueba");
  assert.equal(pedido.status, 202);
  const { conversacion, uso } = await pedido.json();
  assert.deepEqual(uso, { usadas: 1, limite: 1 });

  const { eventos } = await ana.eventos(conversacion);
  const tipos = eventos.map((evento) => evento.tipo);
  assert.deepEqual(tipos.slice(0, 2), ["pregunta", "inicio"]);
  assert.equal(tipos.at(-1), "fin");
  assert.ok(tipos.includes("espera"), "el 429 inicial debe avisar que espera");

  const consultas = eventos.filter((evento) => evento.tipo === "consulta").map((e) => e.datos);
  assert.deepEqual(consultas, [
    { id: 1, texto: "primera consulta", idioma: "es" },
    { id: 2, texto: "second query", idioma: "en" },
    { id: 3, texto: "consulta extra" },
  ]);
  const leyendo = eventos.filter((e) => e.tipo === "fuente" && e.datos.estado === "leyendo");
  assert.ok(leyendo.every((e) => [1, 2, 3].includes(e.datos.consulta)), "cada fuente dice su búsqueda");

  const fuentes = eventos.filter((evento) => evento.tipo === "fuente").map((evento) => evento.datos);
  const listas = fuentes.filter((fuente) => fuente.estado === "lista");
  assert.equal(listas.length, 6);
  const motivos = fuentes.filter((f) => f.estado === "descartada").map((f) => f.motivo);
  assert.equal(motivos.filter((motivo) => motivo === "respondió 403").length, 3);
  assert.equal(motivos.filter((motivo) => motivo === "no aporta al tema").length, 3);

  assert.equal(textoDe(eventos), "", "el informe no va al chat");
  const { informe } = await (await ana.pedir(`/api/conversaciones/${conversacion}/informe`)).json();
  assert.ok(informe.startsWith("# Informe de prueba"));
  assert.ok(!informe.includes("plan interno"), "el razonamiento del modelo no se muestra");
  assert.match(informe, /## Fuentes\n\n- \*\*1\.\*\* \[.+\]\(https:\/\/ejemplo\.test\/.+\)\n- \*\*2\.\*\*/);
  assert.ok(!informe.includes("**3.**"), "solo se listan las fuentes citadas");
  const repeticion = (await ana.eventos(conversacion)).eventos;
  assert.equal(textoDe(repeticion), "", "tampoco al volver a conectarse");

  const seguir = await ana.pedir(`/api/conversaciones/${conversacion}/preguntas`, {
    metodo: "POST",
    cuerpo: { pregunta: "¿Cuál conviene?" },
  });
  assert.equal(seguir.status, 202);
  const turno = ultimoTurno((await ana.eventos(conversacion, { terminales: 2 })).eventos);
  assert.deepEqual(turno[0], { tipo: "pregunta", datos: { texto: "¿Cuál conviene?" } });
  assert.equal(textoDe(turno), "Según el informe, la opción B duplica a la A [2].");
  assert.ok(turno.some((e) => e.tipo === "consulta" && e.datos.texto === "consulta de seguimiento"));
  assert.equal(turno.at(-1).tipo, "fin");

  const pdf = await ana.pedir(`/api/informe/${conversacion}`);
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get("content-disposition"), /filename="tema-de-prueba\.pdf"/);

  const html = await (await ana.pedir(`/api/conversaciones/${conversacion}/informe`)).json();
  assert.equal(html.titulo, "Tema de prueba");
  assert.equal(html.archivo, "tema-de-prueba");
  assert.equal(html.informe, informe);
  assert.equal(html.fuentes.length, 8, "incluye las 2 que sumó el seguimiento");
  assert.deepEqual(
    html.fuentes[0],
    { n: 1, url: html.fuentes[0].url, titulo: html.fuentes[0].titulo, tipo: "oficial", fecha: "2025-03" },
    "con tipo y fecha, sin las notas",
  );
  assert.deepEqual(
    eventos.find((evento) => evento.tipo === "aspectos").datos,
    { lista: ["¿Qué opciones hay?", "¿Cuánto rinde cada una?"] },
  );
  assert.deepEqual(html.intercambios, [
    { pregunta: "¿Cuál conviene?", respuesta: "Según el informe, la opción B duplica a la A [2]." },
  ]);
  assert.deepEqual(
    { ...html.datos, inicio: typeof html.datos.inicio, fin: typeof html.datos.fin },
    { busquedas: 3, idiomas: ["es", "en"], leidas: 6, descartadas: 6, inicio: "number", fin: "number" },
    "los datos son del primer turno, sin la búsqueda del seguimiento",
  );
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");

  const lista = await (await ana.pedir("/api/conversaciones")).json();
  assert.equal(lista.length, 1);
  assert.equal(lista[0].estado, "lista");
  assert.equal(lista[0].titulo, "Tema de prueba");

  const beto = cliente(base);
  await beto.entrar("codigo-de-beto");
  assert.equal((await beto.pedir(`/api/informe/${conversacion}`)).status, 404);
  assert.equal((await beto.pedir(`/api/conversaciones/${conversacion}/informe`)).status, 404);
  assert.equal((await beto.eventos(conversacion)).estado, 404);
  assert.deepEqual(await (await beto.pedir("/api/conversaciones")).json(), []);

  assert.equal((await ana.investigar("Otro tema")).status, 429);
});

test("el historial sobrevive a un reinicio del servidor y se puede borrar", async () => {
  const almacen = await crearAlmacenPGlite();
  const acceso = crearAcceso("ana:codigo-de-ana:0");
  const primero = await levantar({ acceso, almacen, urlLLM: llmSimulado.urlBase, entorno: ENTORNO });
  const antes = cliente(primero.base);
  await antes.entrar("codigo-de-ana");
  const { conversacion } = await (await antes.investigar("Pregunta: ¿Sirve?\nExcluir: nada")).json();
  const original = (await antes.eventos(conversacion)).eventos;
  assert.equal(original.at(-1).tipo, "fin");
  primero.servidor.close();

  const segundo = await levantar({ acceso, almacen, urlLLM: llmSimulado.urlBase, entorno: ENTORNO });
  cerrar.push(segundo.servidor);
  const despues = cliente(segundo.base);
  await despues.entrar("codigo-de-ana");

  const lista = await (await despues.pedir("/api/conversaciones")).json();
  assert.deepEqual(
    lista.map(({ titulo, estado }) => ({ titulo, estado })),
    [{ titulo: "¿Sirve?", estado: "lista" }],
  );

  const repetidos = (await despues.eventos(conversacion, { hastaListo: true })).eventos;
  const sinTexto = (lista) => lista.filter((evento) => !["texto", "listo"].includes(evento.tipo));
  assert.deepEqual(sinTexto(repetidos.slice(0, -1)), sinTexto(original));
  const { informe } = await (await despues.pedir(`/api/conversaciones/${conversacion}/informe`)).json();
  assert.equal(informe, (await almacen.obtener(conversacion)).datos.informe);
  assert.ok(informe.startsWith("# Informe"));
  assert.deepEqual(repetidos.at(-1), { tipo: "listo", datos: { ocupada: false, retomable: false } });

  const pdf = await despues.pedir(`/api/informe/${conversacion}`);
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers.get("content-disposition"), /filename="sirve\.pdf"/);

  await despues.pedir(`/api/conversaciones/${conversacion}/preguntas`, {
    metodo: "POST",
    cuerpo: { pregunta: "¿Y entonces?" },
  });
  const turno = ultimoTurno((await despues.eventos(conversacion, { terminales: 2 })).eventos);
  assert.equal(turno.at(-1).tipo, "fin");

  assert.equal((await despues.pedir(`/api/conversaciones/${conversacion}`, { metodo: "DELETE" })).status, 204);
  assert.equal((await despues.eventos(conversacion)).estado, 404);
  assert.deepEqual(await (await despues.pedir("/api/conversaciones")).json(), []);
  assert.equal(await almacen.obtener(conversacion), null);
});

test("detrás de Cloudflare, el bloqueo por intentos usa CF-Connecting-IP y no el borde que cambia", async () => {
  const { servidor, base: direccion } = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: llmSimulado.urlBase,
    entorno: { ...ENTORNO, CONFIAR_EN_PROXY: "1", CABECERA_IP: "cf-connecting-ip" },
  });
  cerrar.push(servidor);
  const entrar = (codigo, ip, borde) =>
    cliente(direccion).pedir("/api/entrar", {
      metodo: "POST",
      cuerpo: { codigo },
      cabeceras: { "CF-Connecting-IP": ip, "X-Forwarded-For": `${ip}, 104.16.0.${borde}` },
    });

  for (let intento = 1; intento <= 8; intento++) {
    assert.equal((await entrar("codigo-falso", "203.0.113.7", intento)).status, 401);
  }
  assert.equal((await entrar("codigo-de-ana", "203.0.113.7", 99)).status, 429);
  assert.equal((await entrar("codigo-de-ana", "198.51.100.4", 1)).status, 200, "otra IP no queda bloqueada");
});

test("con un modelo lento el progreso dice a cuál se espera, sin acumular avisos seguidos", async () => {
  const lento = await iniciarLLMSimulado({ demoraMs: 60, fallaPrimero: false });
  const { servidor, base: direccion } = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: lento.urlBase,
    entorno: ENTORNO,
    avisoCadaMs: 15,
  });
  cerrar.push(servidor, { close: lento.cerrar });
  const ana = cliente(direccion);
  await ana.entrar("codigo-de-ana");
  const { conversacion } = await (await ana.investigar("Tema de prueba")).json();
  const { eventos } = await ana.eventos(conversacion);
  assert.equal(eventos.at(-1).tipo, "fin");
  const demoras = eventos.filter((evento) => evento.tipo === "demora");
  assert.ok(demoras.length > 0);
  assert.ok(demoras.every(({ datos }) => datos.modelo === "auto" && datos.segundos >= 0));
  // El flujo en vivo manda todas; lo guardado, que es lo que se repite al reconectar, solo la última.
  const repetidos = (await ana.eventos(conversacion, { hastaListo: true })).eventos.map((evento) => evento.tipo);
  assert.ok(repetidos.includes("demora"));
  assert.ok(repetidos.every((tipo, i) => tipo !== "demora" || repetidos[i - 1] !== "demora"));
});

test("el estado informa los saldos de búsqueda solo con sesión", async () => {
  const estado = { web: { usadas: 206, limite: 1000 }, papers: { busquedas: 987, renuevaEnSegundos: 3600 } };
  const { servidor, base: direccion } = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: llmSimulado.urlBase,
    entorno: ENTORNO,
    saldos: async () => estado,
  });
  cerrar.push(servidor);
  const ana = cliente(direccion);
  assert.equal((await ana.pedir("/api/estado")).status, 401);
  await ana.entrar("codigo-de-ana");
  assert.deepEqual(await (await ana.pedir("/api/estado")).json(), estado);
});

test("PDF: el armado se guarda para la próxima descarga y, si no alcanza la memoria, avisa sin caerse", async () => {
  let armados = 0;
  let sinMemoria = false;
  const levantado = await levantar({
    acceso: crearAcceso("carla:codigo-de-carla:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: llmSimulado.urlBase,
    entorno: ENTORNO,
    pdf: async () => {
      armados++;
      if (sinMemoria) throw new ErrorPDF("El informe es demasiado grande para armar el PDF.");
      return Buffer.from("%PDF-prueba");
    },
  });
  cerrar.push(levantado.servidor);
  const carla = cliente(levantado.base);
  await carla.entrar("codigo-de-carla");
  const { conversacion } = await (await carla.investigar("Tema del PDF")).json();
  await carla.eventos(conversacion);

  for (let vez = 0; vez < 2; vez++) {
    const respuesta = await carla.pedir(`/api/informe/${conversacion}`);
    assert.equal(respuesta.status, 200);
    assert.equal(await respuesta.text(), "%PDF-prueba");
  }
  assert.equal(armados, 1, "la segunda descarga usa el PDF guardado");

  const otra = (await (await carla.investigar("Otro tema")).json()).conversacion;
  await carla.eventos(otra);
  sinMemoria = true;
  const fallida = await carla.pedir(`/api/informe/${otra}`);
  assert.equal(fallida.status, 503);
  assert.deepEqual(await fallida.json(), { error: "El informe es demasiado grande para armar el PDF." });
  assert.equal((await carla.pedir("/api/sesion")).status, 200, "el servidor sigue andando");
});

test("retomar: una interrumpida se ofrece para retomar, sigue en el mismo turno y libera las lecturas cortadas", async () => {
  const almacen = crearAlmacenMemoria();
  await almacen.preparar();
  const ahora = Date.now();
  await almacen.guardar({
    id: "cortada",
    dueno: "ana",
    tema: "Tema cortado",
    profundidad: "exhaustiva",
    estado: "interrumpida",
    etapa: "Buscando y leyendo fuentes",
    creada: ahora,
    actualizada: ahora,
    datos: {
      fuentes: [{ n: 1, url: "https://ejemplo.test/leida", titulo: "Leída", notas: "Dato 10." }],
      consultas: ["primera consulta"],
      vistas: ["https://ejemplo.test/leida", "https://ejemplo.test/a-medias"],
      candidatas: 2,
      informe: "",
      intercambios: [],
      eventos: [
        { tipo: "pregunta", datos: { texto: "Tema cortado", profundidad: "exhaustiva" } },
        { tipo: "inicio", datos: { hora: ahora } },
        { tipo: "consulta", datos: { id: 1, texto: "primera consulta" } },
        { tipo: "fuente", datos: { id: 1, url: "https://ejemplo.test/leida", estado: "leyendo", consulta: 1 } },
        { tipo: "fuente", datos: { id: 1, url: "https://ejemplo.test/leida", estado: "lista", n: 1 } },
        { tipo: "fuente", datos: { id: 2, url: "https://ejemplo.test/a-medias", estado: "leyendo", consulta: 1 } },
        // Así se guardaba antes el informe en el chat: ya no se manda.
        { tipo: "texto", datos: { delta: "# Texto viejo del informe" } },
      ],
      rendimiento: [{ texto: "primera consulta", destino: "web", nuevas: 2, leidas: 1, sinAcceso: 0 }],
      destinos: { dominios: [], academico: false, libros: false },
      progreso: {
        planificada: true,
        buscada: false,
        ronda: 0,
        rondasVacias: 0,
        tandasLibresVacias: 0,
        sinAporte: { pagas: 0, libres: 0 },
        terminados: [],
      },
    },
  });
  const levantado = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen,
    urlLLM: llmSimulado.urlBase,
    entorno: ENTORNO,
  });
  cerrar.push(levantado.servidor);
  const ana = cliente(levantado.base);
  await ana.entrar("codigo-de-ana");

  const antes = (await ana.eventos("cortada", { hastaListo: true })).eventos;
  assert.equal(textoDe(antes), "", "el informe guardado a la vieja usanza no se manda");
  assert.deepEqual(antes.at(-1), { tipo: "listo", datos: { ocupada: false, retomable: true } });

  assert.equal((await ana.pedir("/api/conversaciones/cortada/retomar", { metodo: "POST" })).status, 202);
  assert.equal((await ana.pedir("/api/conversaciones/cortada/retomar", { metodo: "POST" })).status, 409);
  const despues = (await ana.eventos("cortada")).eventos;
  const nuevos = despues.slice(antes.length - 1);
  assert.equal(nuevos[0].tipo, "retomada");
  assert.deepEqual(nuevos[1], {
    tipo: "fuente",
    datos: { id: 2, estado: "descartada", motivo: "se cortó mientras se leía" },
  });
  assert.equal(despues.filter((e) => e.tipo === "pregunta").length, 1, "sigue en el mismo turno");
  assert.equal(despues.at(-1).tipo, "fin");
  const { informe } = await (await ana.pedir("/api/conversaciones/cortada/informe")).json();
  assert.ok(informe.startsWith("# Informe de prueba"));
  const lista = await (await ana.pedir("/api/conversaciones")).json();
  assert.equal(lista[0].estado, "lista");
  assert.equal((await ana.pedir("/api/conversaciones/cortada/retomar", { metodo: "POST" })).status, 409);
});

test("retomar: una detenida a mano también se puede retomar", async () => {
  // Modelo propio: el compartido ya gastó en otras pruebas la revisión que propone consultas.
  const propio = await iniciarLLMSimulado();
  after(() => propio.cerrar());
  const levantado = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: propio.urlBase,
    entorno: ENTORNO,
    demoraLectorMs: 400,
  });
  cerrar.push(levantado.servidor);
  const ana = cliente(levantado.base);
  await ana.entrar("codigo-de-ana");
  const { conversacion } = await (await ana.investigar("Tema a detener")).json();
  // Se detiene mientras lee las primeras fuentes (el plan ya está hecho).
  for (let i = 0; i < 50; i++) {
    const { eventos } = await ana.eventos(conversacion, { hastaListo: true });
    if (eventos.some((e) => e.tipo === "fuente")) break;
    await new Promise((listo) => setTimeout(listo, 100));
  }
  await ana.pedir(`/api/conversaciones/${conversacion}/cancelar`, { metodo: "POST" });
  const detenida = (await ana.eventos(conversacion)).eventos;
  assert.equal(detenida.at(-1).tipo, "cancelada");
  const listo = (await ana.eventos(conversacion, { hastaListo: true })).eventos.at(-1);
  assert.deepEqual(listo, { tipo: "listo", datos: { ocupada: false, retomable: true } });

  assert.equal((await ana.pedir(`/api/conversaciones/${conversacion}/retomar`, { metodo: "POST" })).status, 202);
  const final = (await ana.eventos(conversacion, { terminales: 2 })).eventos;
  assert.ok(final.some((e) => e.tipo === "retomada"));
  assert.equal(final.at(-1).tipo, "fin");
});

test("pendientes: se agrega su contenido (texto o PDF), se analiza aparte y se rehace el informe", async () => {
  const propio = await iniciarLLMSimulado();
  after(() => propio.cerrar());
  const levantado = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: propio.urlBase,
    entorno: ENTORNO,
  });
  cerrar.push(levantado.servidor);
  const ana = cliente(levantado.base);
  await ana.entrar("codigo-de-ana");
  const { conversacion } = await (await ana.investigar("Tema con pendientes")).json();
  await ana.eventos(conversacion);
  const ruta = (final) => `/api/conversaciones/${conversacion}${final}`;
  const informe = async () => (await ana.pedir(ruta("/informe"))).json();

  const antes = await informe();
  assert.ok(!antes.informe.includes("revisar a mano"), "la lista no va en el informe");
  assert.equal(antes.paraRehacer, 0);
  const [primera, segunda] = [...new Set(antes.pendientes.map((pendiente) => pendiente.url))];
  assert.ok(primera && segunda);

  const agregar = (cuerpo) => ana.pedir(ruta("/pendientes"), { metodo: "POST", cuerpo });
  assert.equal((await agregar({ url: "https://otra.test/x", texto: "x".repeat(300) })).status, 404);
  assert.equal((await agregar({ url: primera, texto: "muy corto" })).status, 400);
  const texto = "Mediciones del ensayo: el dato 10 y el dato 20, con el detalle del método. ".repeat(5);
  assert.equal((await agregar({ url: primera, texto })).status, 202);

  const esperar = async (condicion) => {
    for (let i = 0; i < 100; i++) {
      const datos = await informe();
      if (condicion(datos)) return datos;
      await new Promise((listo) => setTimeout(listo, 100));
    }
    throw new Error("no terminó a tiempo");
  };
  let datos = await esperar((d) => d.pendientes.find((p) => p.url === primera).estado !== "procesando");
  const agregada = datos.pendientes.find((pendiente) => pendiente.url === primera);
  assert.equal(agregada.estado, "agregada");
  assert.equal(datos.fuentes.at(-1).n, agregada.fuente);
  assert.equal(datos.paraRehacer, 1);
  assert.equal((await agregar({ url: primera, texto })).status, 409, "no se agrega dos veces");

  const { generarPDF } = await import("../src/pdf.js");
  const pdf = await generarPDF({ titulo: "Paper", markdown: `# Paper\n\n## Datos\n\n${texto}`, fuentes: [] });
  const subida = await fetch(`${levantado.base}${ruta("/pendientes")}?url=${encodeURIComponent(segunda)}`, {
    method: "POST",
    headers: { "Content-Type": "application/pdf", Authorization: ana.cabecera() },
    body: pdf,
  });
  assert.equal(subida.status, 202);
  datos = await esperar((d) => d.pendientes.find((p) => p.url === segunda).estado !== "procesando");
  assert.equal(datos.pendientes.find((pendiente) => pendiente.url === segunda).estado, "agregada");
  assert.equal(datos.paraRehacer, 2);

  assert.equal((await ana.pedir(ruta("/rehacer"), { metodo: "POST" })).status, 202);
  const final = (await ana.eventos(conversacion, { terminales: 2 })).eventos;
  assert.ok(final.some((e) => e.tipo === "retomada"));
  assert.ok(final.some((e) => e.tipo === "aviso" && /^Rehago el informe .*2 agregadas a mano/.test(e.datos.texto)));
  assert.equal(final.at(-1).tipo, "fin");
  datos = await informe();
  assert.equal(datos.paraRehacer, 0);
  assert.equal((await ana.pedir(ruta("/rehacer"), { metodo: "POST" })).status, 409);
});

test("solo web: la casilla es solo para PERSONAS_SOLO_WEB y el pedido admite 6.000 caracteres", async () => {
  const { servidor, base: direccion } = await levantar({
    acceso: crearAcceso("ana:codigo-de-ana:0,beto:codigo-de-beto:0"),
    almacen: crearAlmacenMemoria(),
    urlLLM: llmSimulado.urlBase,
    entorno: { ...ENTORNO, PERSONAS_SOLO_WEB: "beto" },
  });
  cerrar.push(servidor);
  const ana = cliente(direccion);
  const beto = cliente(direccion);
  assert.equal((await (await ana.entrar("codigo-de-ana")).json()).soloWeb, null);
  assert.deepEqual((await (await beto.entrar("codigo-de-beto")).json()).soloWeb, { busquedas: 250 });

  const pedir = (quien, tema, soloWeb) => quien.pedir("/api/investigar", { metodo: "POST", cuerpo: { tema, soloWeb } });
  assert.equal((await pedir(ana, "Tema de prueba", true)).status, 403);
  assert.equal((await pedir(beto, "x".repeat(6001), true)).status, 400);

  const pedido = await pedir(beto, `Pregunta: tema de prueba ${"x".repeat(5970)}`, true);
  assert.equal(pedido.status, 202);
  const { conversacion } = await pedido.json();
  const { eventos } = await beto.eventos(conversacion);
  assert.equal(eventos.at(-1).tipo, "fin");
  assert.ok(eventos.some((e) => e.tipo === "aviso" && e.datos.texto.startsWith("Solo web: hasta 250 búsquedas web")));
  const pregunta = await beto.pedir(`/api/conversaciones/${conversacion}/preguntas`, {
    metodo: "POST",
    cuerpo: { pregunta: "x".repeat(2001) },
  });
  assert.equal(pregunta.status, 400, "las preguntas de seguimiento siguen en 2.000");
});
