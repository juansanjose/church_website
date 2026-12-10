const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const script = fs.readFileSync(path.join(__dirname, "../scripts/carrera-sheet/Reservas.gs"), "utf8");

test("reads Gmail body data returned as bytes or unpadded base64url", () => {
  const content = "Referencia / concepto de pago: CARRERA-0001\nPrueba técnica × €";
  const bytes = Buffer.from(content);
  const context = vm.createContext({
    Utilities: {
      base64Decode(encoded) {
        assert.equal(encoded.length % 4, 0);
        return Buffer.from(encoded, "base64");
      },
      newBlob(data) {
        return { getDataAsString: () => Buffer.from(data).toString("utf8") };
      },
    },
  });
  vm.runInContext(script, context);
  for (const data of [Int8Array.from(bytes), bytes.toString("base64url")]) {
    assert.equal(context.cuerpoTexto({ mimeType: "text/plain", body: { data } }), content);
  }
});

test("reconciles status changes from Gmail or the Sheet", () => {
  const context = vm.createContext({});
  vm.runInContext(script, context);
  const { estadoReserva, estadoSincronizado } = context;
  const labels = new Map([["pending", "Pendiente de pago"], ["paid", "Pagado"], ["picked", "Dorsales entregados"]]);
  assert.equal(estadoReserva(["paid", "pending"], labels, 20, "Pendiente de pago"), "Pagado");
  assert.equal(estadoReserva(["paid", "picked"], labels, 20, "Dorsales entregados"), "Pagado");
  assert.equal(estadoReserva([], labels, 0), "Listo para recoger");
  assert.equal(estadoSincronizado("Pendiente de pago", "Pagado", "Pendiente de pago"), "Pagado");
  assert.equal(estadoSincronizado("Pagado", "Pendiente de pago", "Pendiente de pago"), "Pagado");
  assert.equal(estadoSincronizado("Pagado", "Dorsales entregados", "Pendiente de pago"), "Pagado");
});

test("imports reservation emails from both tariff versions", () => {
  const context = vm.createContext({});
  vm.runInContext(script, context);
  const body = [
    "Referencia / concepto de pago: CARRERA-0001",
    "Nombre: Prueba",
    "Email de contacto: prueba@example.invalid",
    "Adultos: 2 × 15,00 € = 30,00 €",
    "Niños: 1 × 5,00 € = 5,00 €",
    "Menores de 3 años: 1 × 0,00 € = 0,00 €",
    "Dorsal 0: 30,00 €",
    "Importe a comprobar: 85,00 €",
  ].join("\n");
  assert.deepEqual(Array.from(context.leerReserva(body)).slice(4), [2, 1, 1, 30, 85, 0, ""]);
  const updated = body.replace("Menores de 3 años", "Peques (0 a 3 años)")
    .replace("Referencia / concepto de pago", "Referencia de la reserva") +
    "\nJóvenes: 2 × 10,00 € = 20,00 €\nDorsales 0: 2";
  assert.deepEqual(Array.from(context.leerReserva(updated)).slice(4), [2, 1, 1, 30, 85, 2, 2]);
});

test("Gmail updates touch only competing reservation labels", () => {
  const changes = [];
  const context = vm.createContext({
    Gmail: { Users: { Threads: { modify: (...args) => changes.push(args) } } },
  });
  vm.runInContext(script, context);
  const labels = new Map([["Pendiente de pago", "pending"], ["Pagado", "paid"]]);
  context.ajustarEtiqueta("thread", ["pending", "INBOX", "carrera"], labels, "Pagado");
  context.ajustarEtiqueta("thread", ["paid", "INBOX", "carrera"], labels, "Pagado");
  assert.equal(JSON.stringify(changes), JSON.stringify([[{ addLabelIds: ["paid"], removeLabelIds: ["pending"] }, "me", "thread"]]));
});

test("reads metadata for imported reservations and appends new ones in reference order", () => {
  const reads = [];
  const writes = [];
  const updates = [];
  const previous = ["CARRERA-0001", "", "", "", "", 1, 0, 0, 0, "", 0, 15, "Pendiente de pago",
    "https://mail.google.com/mail/u/0/#all/abc1", "Pendiente de pago"];
  const body = ["Referencia de la reserva: CARRERA-0002", "Nombre: Prueba", "Email de contacto: prueba@example.invalid",
    "Adultos: 0 × 15,00 €", "Niños: 0 × 5,00 €", "Peques (0 a 3 años): 0 × 0,00 €", "Dorsal 0: 12,00 €",
    "Importe a comprobar: 12,00 €"].join("\n");
  const sheet = {
    getLastRow: () => 2 + writes.length,
    getRange: (row, column) => ({
      getValues: () => column === 16 ? [[false], [false], [false]] : [previous],
      setValue: value => updates.push([row, column, value]),
      setValues: values => writes.push(...values),
      setNumberFormat() {},
      setDataValidation() {},
    }),
  };
  const rule = { requireValueInList: () => rule, requireCheckbox: () => rule, setAllowInvalid: () => rule, build: () => rule };
  const context = vm.createContext({
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => "test@example.invalid", setProperty() {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => sheet }), newDataValidation: () => rule },
    Gmail: { Users: {
      getProfile: () => ({ emailAddress: "sanpablodelacruz.madrid@gmail.com" }),
      Labels: { list: () => ({ labels: [{ id: "pending", name: "Pendiente de pago" }, { id: "paid", name: "Pagado" }] }) },
      Messages: {
        list: () => ({ messages: [{ id: "1", threadId: "abc1" }, { id: "3", threadId: "abc3" }, { id: "2", threadId: "abc2" }] }),
        get: (_, id, { format }) => {
          reads.push([id, format]);
          return { internalDate: "0", labelIds: [id === "1" ? "paid" : "pending"], payload: { headers: [
            { name: "From", value: "test@example.invalid" }, { name: "Subject", value: `[Carrera] CARRERA-000${id} | Prueba` },
          ], body: { data: format === "full" ? body.replace("CARRERA-0002", `CARRERA-000${id}`) : "" } } };
        },
      },
    } },
  });
  vm.runInContext(script, context);
  context.prepararColumnas = () => {};
  context.ajustarColumnas = () => {};
  context.cuerpoTexto = payload => payload.body.data;
  context.sincronizarReservas();
  assert.deepEqual(reads, [["1", "metadata"], ["3", "full"], ["2", "full"]]);
  assert.deepEqual(updates, [[2, 13, "Pagado"], [2, 15, "Pagado"]]);
  assert.deepEqual(writes.map(row => row[0]), ["CARRERA-0002", "CARRERA-0003"]);
  assert.equal(writes[0][10], 12);
  assert.match(writes[0][13], /#all\/abc2$/);
});

test("immediately syncs edits to reservation status cells", () => {
  const context = vm.createContext({});
  vm.runInContext(script, context);
  const calls = [];
  context.sincronizarReservas = (...args) => calls.push(args);
  context.procesarConfirmacionesPago = () => {};
  const edit = (name, row, start, end) => context.alCambiarEstado({
    range: {
      getSheet: () => ({ getName: () => name }),
      getRow: () => row,
      getLastRow: () => row,
      getColumn: () => start,
      getLastColumn: () => end,
    },
  });
  edit("Reservas", 1, 13, 13);
  edit("Otra hoja", 4, 13, 13);
  edit("Reservas", 4, 2, 12);
  edit("Reservas", 2, 13, 13);
  edit("Reservas", 4, 12, 14);
  context.sincronizarGmail();
  assert.deepEqual(calls, [[], [], [true]]);
});

test("sends a payment confirmation only after payment and records it once", () => {
  let checked = true;
  let status = "Pagado";
  let answer = "NO";
  let recorded;
  const sent = [];
  const pending = new Map();
  const values = () => ["CARRERA-0123", "", "María", "García López", "test@example.invalid", 1, 2, 1, 0, 1, 15, 55, status];
  const dateCell = {
    isBlank: () => !recorded,
    setValue: (value) => { recorded = value; return dateCell; },
    setNumberFormat() {},
  };
  const sheet = {
    getName: () => "Reservas",
    getRange: (_, column) => {
      if (column === 17) return dateCell;
      if (column === 16) return selection;
      return { getValues: () => [values()] };
    },
  };
  const selection = {
    getSheet: () => sheet,
    getRow: () => 2,
    getColumn: () => 16,
    getNumRows: () => 1,
    getNumColumns: () => 1,
    getValue: () => checked,
    check: () => { checked = true; return selection; },
    uncheck: () => { checked = false; return selection; },
    setNote() {},
    clearNote() {},
  };
  const context = vm.createContext({
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getActiveRange: () => selection, toast() {} }),
      getUi: () => ({
        ButtonSet: { YES_NO: "YES_NO" }, Button: { YES: "YES" },
        alert: (_, message) => {
          assert.match(message, /María García López\ntest@example\.invalid/);
          return answer;
        },
      }),
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (key) => pending.get(key),
      setProperty: (key, value) => pending.set(key, value),
      deleteProperty: (key) => pending.delete(key),
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Gmail: { Users: {
      getProfile: () => ({ emailAddress: "sanpablodelacruz.madrid@gmail.com" }),
      Messages: { list: () => ({}), send: ({ raw }) => sent.push(Buffer.from(raw, "base64url").toString()) },
    } },
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      base64Encode: (value) => Buffer.from(value).toString("base64"),
      base64EncodeWebSafe: (value) => Buffer.from(value).toString("base64url"),
    },
  });
  vm.runInContext(script, context);
  context.onEdit({ range: selection, value: "TRUE" });
  assert.equal(checked, false);
  assert.equal(pending.size, 0);
  answer = "YES";
  checked = true;
  context.onEdit({ range: selection, value: "TRUE" });
  const [key, reviewed] = [...pending][0];
  status = "Pendiente de pago";
  context.confirmarPago(selection, key, reviewed);
  assert.equal(pending.size, 0);
  assert.equal(sent.length, 0);
  status = "Pagado";
  context.solicitarConfirmacionPago();
  context.confirmarPago(selection, key, reviewed);
  context.confirmarPago(selection, key, reviewed);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /To: test@example\.invalid\r\nSubject: Pago confirmado - CARRERA-0123/);
  const body = Buffer.from(sent[0].split("\r\n\r\n")[1], "base64").toString();
  assert.match(body, /Hola, María García López:/);
  assert.match(body, /Adultos: 1\r\nJóvenes: 2\r\nNiños: 1/);
  assert.match(body, /Dorsal 0: 1 · 15,00\s€\r\nImporte recibido: 55,00\s€/);
  assert.ok(recorded);
});

test("moves whole ticket columns once and preserves the existing status and sent date", () => {
  const context = vm.createContext({});
  vm.runInContext(script, context);
  const headers = [
    "Referencia", "Fecha de reserva", "Nombre", "Apellidos", "Email", "Adultos", "Niños",
    "Peques (0 a 3 años en la tarifa actual)", "Dorsal 0 (€)", "Total (€)", "Estado",
    "Correo en Gmail", "Estado importado de Gmail", "Jóvenes (15 a 25 años)", "Cantidad de Dorsales 0",
    "Enviar confirmación de pago", "Confirmación de pago enviada",
  ];
  const data = ["CARRERA-0123", "", "", "", "", 1, 2, 3, 15, 90, "Pagado", "Abrir correo", "Pagado", 4, 1, true, "04/12/2026"];
  const moves = [];
  const sheet = {
    getLastRow: () => 2,
    getRange: (_, col) => ({ col, getValues: () => [headers.slice()] }),
    moveColumns: ({ col }, destination) => {
      moves.push([col, destination]);
      for (const row of [headers, data]) row.splice(destination - 1, 0, ...row.splice(col - 1, 1));
    },
    isColumnHiddenByUser: (col) => col === 15,
  };
  context.prepararColumnas(sheet);
  context.prepararColumnas(sheet);
  assert.deepEqual(moves, [[14, 7], [15, 10]]);
  assert.deepEqual(data.slice(5), [1, 4, 2, 3, 1, 15, 90, "Pagado", "Abrir correo", "Pagado", true, "04/12/2026"]);
});
