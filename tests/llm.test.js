import assert from "node:assert/strict";
import { test } from "node:test";
import { leerConfig } from "../src/config.js";
import { crearLLM, ErrorLLM } from "../src/llm.js";
import { iniciarLLMSimulado } from "./simulados.js";

const PEDIDO = [{ role: "user", content: "Resumí la página o respondé IRRELEVANTE" }];
const proveedor = (simulado) => ({ urlBase: simulado.urlBase, clave: "", modelo: "auto" });

test("si un proveedor no tiene cupo se pasa al siguiente sin esperar y se lo deja descansar", async () => {
  const agotado = await iniciarLLMSimulado({ sinCupo: true });
  const disponible = await iniciarLLMSimulado({ fallaPrimero: false });
  const esperas = [];
  const llm = crearLLM([proveedor(agotado), proveedor(disponible)], { esperas: [10000] });
  try {
    const opciones = { alEsperar: (segundos) => esperas.push(segundos) };
    assert.match(await llm.completar(PEDIDO, opciones), /Notas/);
    assert.match(await llm.completar(PEDIDO, opciones), /Notas/);
    assert.deepEqual(esperas, []);
    assert.equal(agotado.estado.pedidos, 1, "el agotado no se vuelve a probar mientras descansa");
    assert.equal(disponible.estado.pedidos, 2);
  } finally {
    agotado.cerrar();
    disponible.cerrar();
  }
});

test("si todos fallan se reintenta con espera y al final se informa el error", async () => {
  const agotado = await iniciarLLMSimulado({ sinCupo: true });
  const esperas = [];
  const llm = crearLLM([proveedor(agotado)], { esperas: [5, 5] });
  try {
    await assert.rejects(
      llm.completar(PEDIDO, { alEsperar: (segundos) => esperas.push(segundos) }),
      (error) => error instanceof ErrorLLM && /respondió 429/.test(error.message),
    );
    assert.equal(esperas.length, 2);
    assert.equal(agotado.estado.pedidos, 3);
  } finally {
    agotado.cerrar();
  }
});

test("sin proveedores configurados el error lo dice, sin reintentar", async () => {
  const esperas = [];
  await assert.rejects(
    crearLLM([]).completar(PEDIDO, { alEsperar: (segundos) => esperas.push(segundos) }),
    /No hay proveedores de modelos configurados/,
  );
  assert.deepEqual(esperas, []);
});

test("configuración: proveedores numerados con clave, o el endpoint único como respaldo", () => {
  const varios = leerConfig({
    LLM_1_URL: "https://uno.test/v1/",
    LLM_1_CLAVE: "clave-uno",
    LLM_1_MODELO: "modelo-uno, modelo-respaldo",
    LLM_2_URL: "https://sin-clave.test/v1",
    LLM_3_URL: "https://tres.test/v1",
    LLM_3_CLAVE: "clave-tres",
    PORT: "10000",
    CONFIAR_EN_PROXY: "2",
  });
  assert.deepEqual(varios.proveedores, [
    { urlBase: "https://uno.test/v1", clave: "clave-uno", modelo: "modelo-uno" },
    { urlBase: "https://uno.test/v1", clave: "clave-uno", modelo: "modelo-respaldo" },
    { urlBase: "https://tres.test/v1", clave: "clave-tres", modelo: "auto" },
  ]);
  assert.equal(varios.puerto, 10000);
  assert.equal(varios.confiarEnProxy, 2);
  assert.deepEqual(leerConfig({}).proveedores, []);
  assert.deepEqual(leerConfig({ LLM_URL_BASE: "http://localhost:8080/v1/" }).proveedores, [
    { urlBase: "http://localhost:8080/v1", clave: "", modelo: "auto" },
  ]);
});

test("si el proveedor corta la respuesta por largo, se le pide que siga y se une el texto", async () => {
  const pedidos = [];
  const falso = async (url, opciones) => {
    const { messages } = JSON.parse(opciones.body);
    pedidos.push(messages);
    const [content, finish_reason] = pedidos.length === 1 ? ["Primera parte, ", "length"] : ["segunda parte.", "stop"];
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason }] }));
  };
  const llm = crearLLM([{ urlBase: "http://proveedor.test/v1", clave: "", modelo: "m" }], { fetch: falso });
  assert.equal(await llm.completar(PEDIDO), "Primera parte, segunda parte.");
  assert.equal(pedidos.length, 2);
  assert.deepEqual(pedidos[1].slice(-2).map((mensaje) => mensaje.role), ["assistant", "user"]);
  assert.equal(pedidos[1].at(-2).content, "Primera parte, ");
});

test("si un proveedor responde sin JSON, el reintento va al siguiente", async () => {
  const urls = [];
  const falso = async (url) => {
    urls.push(String(url));
    const content = String(url).includes("uno.test") ? "No puedo ayudar con eso." : '{"consultas": ["a"]}';
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
  };
  const llm = crearLLM(
    [
      { urlBase: "http://uno.test/v1", clave: "", modelo: "m" },
      { urlBase: "http://dos.test/v1", clave: "", modelo: "m" },
    ],
    { fetch: falso },
  );
  assert.deepEqual(await llm.completarJSON(PEDIDO), { consultas: ["a"] });
  assert.deepEqual(await llm.completarJSON(PEDIDO), { consultas: ["a"] });
  assert.deepEqual(
    urls.map((url) => new URL(url).host),
    ["uno.test", "dos.test", "dos.test"],
    "el que respondió bien queda como preferido",
  );
});

test("mientras un modelo no contesta se avisa a cuál se espera, y al terminar deja de avisar", async () => {
  const demoras = [];
  const lento = async (url, opciones) => {
    const { model } = JSON.parse(opciones.body);
    await new Promise((listo) => setTimeout(listo, model === "lento" ? 130 : 0));
    if (model === "lento") return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Listo." }, finish_reason: "stop" }] }));
  };
  const llm = crearLLM(
    [
      { urlBase: "http://uno.test/v1", clave: "", modelo: "lento" },
      { urlBase: "http://dos.test/v1", clave: "", modelo: "rapido" },
    ],
    { fetch: lento, avisoCadaMs: 40 },
  );
  assert.equal(await llm.completar(PEDIDO, { alDemorar: (demora) => demoras.push(demora) }), "Listo.");
  assert.ok(demoras.length >= 2, "avisa más de una vez mientras espera");
  assert.ok(demoras.every(({ modelo, segundos }) => modelo === "lento" && Number.isInteger(segundos)));
  const avisadas = demoras.length;
  await new Promise((listo) => setTimeout(listo, 120));
  assert.equal(demoras.length, avisadas);
});
