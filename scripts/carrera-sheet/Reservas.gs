const CABECERAS = [
  "Referencia", "Fecha de reserva", "Nombre", "Apellidos", "Email",
  "Adultos", "Jóvenes (15 a 25 años)", "Niños", "Peques (0 a 3 años en la tarifa actual)",
  "Cantidad de Dorsales 0", "Dorsal 0 (€)", "Total (€)", "Estado", "Correo en Gmail",
  "Estado importado de Gmail", "Enviar confirmación de pago", "Confirmación de pago enviada",
];
const COLUMNA_JOVENES = 7;
const COLUMNA_CANTIDAD_DORSAL_0 = 10;
const COLUMNA_IMPORTES = 11;
const COLUMNA_ESTADO = 13;
const COLUMNA_ENLACE = 14;
const COLUMNA_GMAIL = 15;
const CORREO_PARROQUIA = "sanpablodelacruz.madrid@gmail.com";
const COLUMNA_ENVIAR_PAGO = 16;
const COLUMNA_PAGO_ENVIADO = 17;
const ESTADOS = ["Pendiente de pago", "Pagado", "Listo para recoger", "Dorsales entregados"];
const HISTORIAL_GMAIL = "ULTIMO_HISTORIAL_GMAIL";
const CORREO_PENDIENTE = "PAGO_PENDIENTE:";

function onOpen() {
  SpreadsheetApp.getUi().createMenu("Carrera")
    .addItem("Sincronizar ahora", "sincronizarReservas")
    .addItem("Confirmar envío de pago", "solicitarConfirmacionPago")
    .addToUi();
}

function instalarSincronizacion() {
  sincronizarReservas();
  const handlers = ["sincronizarReservas", "sincronizarGmail", "alCambiarEstado"];
  const oldTriggers = ScriptApp.getProjectTriggers().filter((trigger) => handlers.includes(trigger.getHandlerFunction()));
  ScriptApp.newTrigger("alCambiarEstado").forSpreadsheet(SpreadsheetApp.getActive()).onEdit().create();
  ScriptApp.newTrigger("sincronizarGmail").timeBased().everyMinutes(1).create();
  oldTriggers.forEach((trigger) => ScriptApp.deleteTrigger(trigger));
}

function alCambiarEstado(event) {
  const range = event.range;
  if (range.getSheet().getName() !== "Reservas" || range.getLastRow() < 2) return;
  if (range.getColumn() <= COLUMNA_ESTADO && range.getLastColumn() >= COLUMNA_ESTADO) {
    sincronizarReservas();
  }
}

function onEdit(event) {
  const range = event.range;
  if (range.getSheet().getName() !== "Reservas" || range.getRow() < 2 ||
      range.getColumn() !== COLUMNA_ENVIAR_PAGO || range.getNumRows() !== 1 ||
      range.getNumColumns() !== 1 || (event.value !== "TRUE" && event.value !== true)) return;
  try {
    pedirConfirmacionPago(range, true);
  } catch (error) {
    event.source.toast("Si no aparece la confirmación, usa Carrera → Confirmar envío de pago.");
    console.error("No se pudo abrir la confirmación desde la casilla.", error.name);
  }
}

function datosPago(values) {
  const [reference, , first, last, rawEmail, adults, young, children, infants, zero, donation, total, status] = values;
  const email = String(rawEmail).replace(/^'(?=[=+@-])/, "");
  if (!/^CARRERA-\d{4,}$/.test(reference) ||
      !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email) ||
      !Number.isFinite(total) || total <= 0 || !ESTADOS.slice(1).includes(status)) return null;
  return { reference, name: [first, last].filter(Boolean).join(" "), email, adults, young, children, infants, zero, donation, total };
}

function solicitarConfirmacionPago() {
  pedirConfirmacionPago(SpreadsheetApp.getActiveSpreadsheet().getActiveRange(), false);
}

function pedirConfirmacionPago(selected, fromCheckbox) {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const ui = SpreadsheetApp.getUi();
  if (!selected || selected.getSheet().getName() !== "Reservas" || selected.getRow() < 2 || selected.getNumRows() !== 1) {
    ui.alert("Selecciona una sola fila de Reservas.");
    return;
  }
  const sheet = selected.getSheet();
  const row = selected.getRow();
  const checkbox = sheet.getRange(row, COLUMNA_ENVIAR_PAGO);
  const sent = sheet.getRange(row, COLUMNA_PAGO_ENVIADO);
  const values = () => sheet.getRange(row, 1, 1, COLUMNA_ESTADO).getValues()[0];
  if (fromCheckbox && checkbox.getValue() !== true) return;
  const payment = datosPago(values());
  if (!payment || !sent.isBlank()) {
    if (fromCheckbox && sent.isBlank()) checkbox.uncheck();
    ui.alert("Selecciona una reserva con pago comprobado, correo válido y confirmación pendiente.");
    return;
  }
  const properties = PropertiesService.getScriptProperties();
  const key = CORREO_PENDIENTE + payment.reference;
  if (properties.getProperty(key)) {
    spreadsheet.toast("Esta confirmación ya está pendiente de Gmail.");
    return;
  }
  const amount = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" }).format(payment.total);
  const response = ui.alert(
    "Confirmar envío de pago",
    `${payment.reference}\n${payment.name}\n${payment.email}\nImporte recibido: ${amount}\n\n¿Enviar el correo?`,
    ui.ButtonSet.YES_NO,
  );
  const confirmed = response === ui.Button.YES;
  if (!confirmed && !fromCheckbox) return;
  const reviewed = JSON.stringify(payment);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    spreadsheet.toast("La hoja está sincronizando. Vuelve a intentarlo.");
    return;
  }
  try {
    if (properties.getProperty(key) || !sent.isBlank()) return;
    if (JSON.stringify(datosPago(values())) !== reviewed) {
      spreadsheet.toast("La reserva cambió. Revísala antes de confirmar el envío.");
      return;
    }
    if (!confirmed) {
      checkbox.uncheck();
      checkbox.clearNote();
      return;
    }
    if (fromCheckbox && checkbox.getValue() !== true) return;
    checkbox.check().setNote("Envío confirmado. Pendiente de Gmail.");
    properties.setProperty(key, reviewed);
    spreadsheet.toast("Envío confirmado. Gmail lo procesará en la próxima sincronización.");
  } finally {
    lock.releaseLock();
  }
}

function procesarConfirmacionesPago() {
  const properties = PropertiesService.getScriptProperties();
  const pending = Object.entries(properties.getProperties()).filter(([key]) => key.startsWith(CORREO_PENDIENTE));
  if (!pending.length) return;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Reservas");
  if (!sheet || sheet.getLastRow() < 2) return;
  const references = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().flat();
  for (const [key, payment] of pending) {
    const index = references.indexOf(key.slice(CORREO_PENDIENTE.length));
    if (index < 0) {
      properties.deleteProperty(key);
      continue;
    }
    try {
      confirmarPago(sheet.getRange(index + 2, COLUMNA_ENVIAR_PAGO), key, payment);
    } catch (error) {
      console.error("Error al enviar una confirmación de pago.", error.name);
    }
  }
}

function confirmarPago(selection, key, reviewed) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  const properties = PropertiesService.getScriptProperties();
  try {
    if (properties.getProperty(key) !== reviewed) return;
    const sheet = selection.getSheet();
    const row = selection.getRow();
    const sent = sheet.getRange(row, COLUMNA_PAGO_ENVIADO);
    if (!sent.isBlank() || selection.getValue() !== true) return;
    const payment = datosPago(sheet.getRange(row, 1, 1, COLUMNA_ESTADO).getValues()[0]);
    if (!payment || JSON.stringify(payment) !== reviewed) {
      selection.setNote("La reserva cambió. Revísala y confirma el envío de nuevo desde el menú Carrera.");
      return;
    }
    const { reference, name, email, adults, young, children, infants, zero, donation, total } = payment;
    if (Gmail.Users.getProfile("me").emailAddress.toLowerCase() !== CORREO_PARROQUIA) {
      throw new Error("El envío debe realizarse desde el correo de la parroquia.");
    }
    const id = `pago.${reference.toLowerCase()}@sanpablodelacruz.com`;
    const existing = Gmail.Users.Messages.list("me", { q: "in:sent rfc822msgid:" + id, maxResults: 1 });
    if (!existing.messages?.length) {
      const money = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
      const tickets = [["Adultos", adults], ["Jóvenes", young], ["Niños", children], ["Peques", infants]]
        .filter(([, count]) => Number(count) > 0)
        .map(([label, count]) => `${label}: ${count}`);
      const donationOnly = !tickets.length;
      if (Number(donation) > 0) tickets.push(`Dorsal 0: ${zero ? zero + " · " : ""}${money.format(donation)}`);
      const body = [
        name ? `Hola, ${name}:` : "Hola:",
        "",
        donationOnly ? "Hemos recibido tu donativo para la Carrera Familiar Solidaria." :
          "Hemos recibido el pago de tu reserva para la Carrera Familiar Solidaria.",
        `Reserva ${reference}`,
        ...tickets,
        `Importe recibido: ${money.format(total)}`,
        "",
        donationOnly ? "Gracias por colaborar con Cáritas parroquial." :
          "Puedes recoger tus dorsales en la secretaría de la parroquia. Consulta los horarios en la web.",
        "https://www.sanpablodelacruz.com/carrera-solidaria/",
        "",
        "Parroquia San Pablo de la Cruz",
      ].join("\r\n");
      const encodedBody = Utilities.base64Encode(body, Utilities.Charset.UTF_8).match(/.{1,76}/g).join("\r\n");
      const mime = [
        "From: " + CORREO_PARROQUIA,
        "To: " + email,
        "Subject: Pago confirmado - " + reference,
        "Message-ID: <" + id + ">",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        encodedBody,
      ].join("\r\n");
      Gmail.Users.Messages.send({ raw: Utilities.base64EncodeWebSafe(mime) }, "me");
    }
    sent.setValue(new Date()).setNumberFormat("dd/MM/yyyy HH:mm");
    selection.clearNote();
  } catch (error) {
    selection.uncheck().setNote("No se pudo registrar el envío. Revisa Enviados antes de volver a marcar.");
    throw error;
  } finally {
    if (properties.getProperty(key) === reviewed) properties.deleteProperty(key);
    lock.releaseLock();
  }
}

function sincronizarGmail() {
  procesarConfirmacionesPago();
  sincronizarReservas(true);
}

function prepararColumnas(sheet) {
  const range = sheet.getRange(1, 1, 1, CABECERAS.length);
  if (!sheet.getLastRow()) {
    range.setValues([CABECERAS]);
  } else {
    const headings = range.getValues()[0];
    const infants = headings.indexOf("Menores de 3 años");
    if (infants >= 0) headings[infants] = CABECERAS[8];
    if (new Set(headings).size !== CABECERAS.length || CABECERAS.some((name) => !headings.includes(name))) {
      throw new Error("Las cabeceras de Reservas no coinciden con la estructura esperada.");
    }
    for (const column of [COLUMNA_JOVENES, COLUMNA_CANTIDAD_DORSAL_0]) {
      const source = headings.indexOf(CABECERAS[column - 1]);
      if (source + 1 === column) continue;
      if (source < column - 1) throw new Error("Revisa el orden de las columnas de dorsales.");
      sheet.moveColumns(sheet.getRange(1, source + 1), column);
      headings.splice(column - 1, 0, ...headings.splice(source, 1));
    }
    if (headings.some((name, index) => name !== CABECERAS[index])) {
      throw new Error("Revisa el orden de las cabeceras de Reservas.");
    }
    if (infants >= 0) sheet.getRange(1, 9).setValue(CABECERAS[8]);
  }
  if (!sheet.isColumnHiddenByUser(COLUMNA_GMAIL)) sheet.hideColumns(COLUMNA_GMAIL);
}

function sincronizarReservas(soloSiHayCambios = false) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const properties = PropertiesService.getScriptProperties();
    const configured = properties.getProperty("REMITENTE_RESERVAS") || "";
    const sender = configured.trim().toLowerCase();
    if (!/^[\w.!#$%&'*+/=?^{}|~-]+@[\w.-]+\.[a-z]{2,}$/i.test(sender)) {
      throw new Error("Configura REMITENTE_RESERVAS con la dirección del remitente SMTP.");
    }
    const profile = Gmail.Users.getProfile("me");
    if (profile.emailAddress.toLowerCase() !== CORREO_PARROQUIA) {
      throw new Error("Ejecuta el proyecto desde la cuenta de Gmail de la parroquia.");
    }
    const historyId = String(profile.historyId || "");

    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = spreadsheet.getSheetByName("Reservas") || spreadsheet.insertSheet("Reservas");
    prepararColumnas(sheet);
    const existing = new Map();
    const importedThreads = new Set();
    const lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      sheet.getRange(2, 1, lastRow - 1, COLUMNA_GMAIL).getValues().forEach((values, index) => {
        const threadId = /^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/([\da-f]+)$/i.exec(values[COLUMNA_ENLACE - 1])?.[1];
        const young = values[COLUMNA_JOVENES - 1];
        const zero = values[COLUMNA_CANTIDAD_DORSAL_0 - 1];
        const total = values[COLUMNA_IMPORTES];
        if (threadId && Number.isFinite(total) && young !== "" && (zero !== "" || !values[COLUMNA_IMPORTES - 1])) {
          importedThreads.add(threadId);
        }
        existing.set(values[0], {
          row: index + 2, status: values[COLUMNA_ESTADO - 1], gmailStatus: values[COLUMNA_GMAIL - 1],
          threadId, young, zero, total,
        });
      });
    }
    if (soloSiHayCambios === true && historyId && historyId === properties.getProperty(HISTORIAL_GMAIL) &&
        ![...existing.values()].some(({ status, gmailStatus }) => status !== gmailStatus)) return;
    const labels = new Map((Gmail.Users.Labels.list("me").labels || []).map(({ id, name }) => [id, name]));
    const statusLabels = new Map([...labels].filter(([, name]) => ESTADOS.includes(name)).map(([id, name]) => [name, id]));
    let pageToken;
    const imported = [];
    const q = "from:" + sender + " subject:CARRERA {to:" + CORREO_PARROQUIA + " to:sanpablodelacruz@gmail.com}";
    do {
      const result = Gmail.Users.Messages.list("me", { q, maxResults: 100, pageToken });
      for (const { id, threadId } of result.messages || []) {
        const metadataOnly = importedThreads.has(threadId);
        const message = Gmail.Users.Messages.get("me", id, metadataOnly
          ? { format: "metadata", metadataHeaders: ["From", "Subject"] }
          : { format: "full" });
        const header = (name) => (message.payload.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
        const from = header("from").trim().match(/<([^<>]+)>$|^([^<>\s]+)$/);
        const reference = /^\[Carrera\] (CARRERA-\d{4,}) \|/.exec(header("subject"))?.[1];
        if ((from?.[1] || from?.[2] || "").toLowerCase() !== sender || !reference) continue;
        const previous = existing.get(reference);
        if (previous && !previous.row) continue;
        let reservation;
        if (!metadataOnly || previous?.threadId !== threadId) {
          const payload = metadataOnly ? Gmail.Users.Messages.get("me", id, { format: "full" }).payload : message.payload;
          reservation = leerReserva(cuerpoTexto(payload));
          if (reservation?.[0] !== reference) continue;
        }
        const messageLabels = message.labelIds || [];
        const status = estadoReserva(messageLabels, labels, reservation?.[8] ?? previous.total, previous?.gmailStatus);
        if (previous) {
          const next = estadoSincronizado(previous.status, status, previous.gmailStatus);
          ajustarEtiqueta(threadId, messageLabels, statusLabels, next);
          if (previous.status !== next) sheet.getRange(previous.row, COLUMNA_ESTADO).setValue(next);
          if (previous.gmailStatus !== next) sheet.getRange(previous.row, COLUMNA_GMAIL).setValue(next);
          if (reservation && reservation[9] !== previous.young) sheet.getRange(previous.row, COLUMNA_JOVENES).setValue(reservation[9]);
          if (reservation && reservation[10] !== previous.zero) sheet.getRange(previous.row, COLUMNA_CANTIDAD_DORSAL_0).setValue(reservation[10]);
        } else {
          const [, first, last, email, adults, children, infants, donation, total, young, zero] = reservation;
          ajustarEtiqueta(threadId, messageLabels, statusLabels, status);
          imported.push([
            reference, new Date(Number(message.internalDate)), first, last, email,
            adults, young, children, infants, zero, donation, total, status,
            "https://mail.google.com/mail/u/0/#all/" + threadId, status,
          ]);
        }
        existing.set(reference, {});
      }
      pageToken = result.nextPageToken;
    } while (pageToken);
    if (imported.length) {
      imported.sort(([left], [right]) => left.localeCompare(right, "es", { numeric: true }));
      const firstRow = sheet.getLastRow() + 1;
      sheet.getRange(firstRow, 1, imported.length, COLUMNA_GMAIL).setValues(imported);
      sheet.getRange(firstRow, 2, imported.length, 1).setNumberFormat("dd/MM/yyyy HH:mm");
    }
    const reservationCount = sheet.getLastRow() - 1;
    if (reservationCount > 0) {
      const rule = SpreadsheetApp.newDataValidation().requireValueInList(ESTADOS, true).setAllowInvalid(false).build();
      sheet.getRange(2, COLUMNA_ESTADO, reservationCount, 1).setDataValidation(rule);
      const checkbox = SpreadsheetApp.newDataValidation().requireCheckbox().setAllowInvalid(false).build();
      const emailControls = sheet.getRange(2, COLUMNA_ENVIAR_PAGO, reservationCount, 1);
      emailControls.setDataValidation(checkbox);
      const blankControls = emailControls.getValues().flatMap(([value], index) => value === "" ? ["P" + (index + 2)] : []);
      if (blankControls.length) sheet.getRangeList(blankControls).setValue(false);
    }
    ajustarColumnas(sheet, reservationCount, COLUMNA_PAGO_ENVIADO);
    if (historyId) properties.setProperty(HISTORIAL_GMAIL, historyId);
  } finally {
    lock.releaseLock();
  }
}

function ajustarColumnas(sheet, reservationCount, lastColumn) {
  if (reservationCount > 0) {
    sheet.getRange(2, COLUMNA_IMPORTES, reservationCount, 2).setNumberFormat("0.00");
    const links = sheet.getRange(2, COLUMNA_ENLACE, reservationCount, 1).getValues();
    links.forEach(([url], index) => {
      if (typeof url === "string" && url.startsWith("https://mail.google.com/mail/u/0/#all/")) {
        const link = SpreadsheetApp.newRichTextValue().setText("Abrir correo").setLinkUrl(url).build();
        sheet.getRange(index + 2, COLUMNA_ENLACE).setRichTextValue(link);
      }
    });
  }
  const visible = sheet.getRange(1, 1, reservationCount + 1, lastColumn);
  const [banding] = visible.getBandings();
  if (!banding || (banding.getRange().getRow() === 1 && banding.getRange().getColumn() === 1)) {
    const table = banding ? banding.setRange(visible) : visible.applyRowBanding();
    table.setHeaderRowColor("#2e4a37").setFirstRowColor("#ffffff").setSecondRowColor("#edf3ee");
  }
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, lastColumn).setFontWeight("bold").setFontColor("#ffffff").setBackground("#2e4a37");
  visible.setWrap(true).setHorizontalAlignment("center").setVerticalAlignment("middle");
}

function configurarVistaReservas() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Reservas");
  sheet.getRange(1, 1, sheet.getLastRow(), CABECERAS.length).setHorizontalAlignment("center").setVerticalAlignment("middle");
  const status = sheet.getRange("M2:M");
  const checked = "=$P2=TRUE";
  const colors = [
    ["Pendiente de pago", "#fce8c3", "#633b00"],
    ["Pagado", "#dce9fb", "#174578"],
    ["Listo para recoger", "#d8eee5", "#14533a"],
  ];
  const matches = new Set(colors.map(([label]) => label));
  const existing = sheet.getConditionalFormatRules().filter((rule) => {
    const condition = rule.getBooleanCondition();
    if (!condition) return true;
    const type = condition.getCriteriaType();
    const [value] = condition.getCriteriaValues();
    const column = type === SpreadsheetApp.BooleanCriteria.TEXT_EQUAL_TO && matches.has(value) ? COLUMNA_ESTADO :
      type === SpreadsheetApp.BooleanCriteria.CUSTOM_FORMULA && value === checked ? COLUMNA_ENVIAR_PAGO : null;
    return !column || !rule.getRanges().every((range) => range.getColumn() === column && range.getNumColumns() === 1);
  });
  const rules = colors.map(([label, background, foreground]) => SpreadsheetApp.newConditionalFormatRule()
    .whenTextEqualTo(label).setBackground(background).setFontColor(foreground).setBold(true).setRanges([status]).build());
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(checked)
    .setBackground("#d8eee5").setFontColor("#14533a").setRanges([sheet.getRange("P2:P")]).build());
  sheet.setConditionalFormatRules([...rules, ...existing]);
}

function cuerpoTexto(part) {
  if (part.mimeType === "text/plain" && part.body?.data) {
    const data = part.body.data;
    if (typeof data !== "string") {
      return Utilities.newBlob(Array.from(data)).getDataAsString("UTF-8");
    }
    const base64 = data.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return Utilities.newBlob(Utilities.base64Decode(padded)).getDataAsString("UTF-8");
  }
  for (const nested of part.parts || []) {
    const body = cuerpoTexto(nested);
    if (body) return body;
  }
  return "";
}

function leerReserva(body) {
  const field = (label) => body.split(/\r?\n/).find((line) => line.startsWith(label + ": "))?.slice(label.length + 2) || "";
  const safe = (value) => /^\s*[=+@-]/.test(value) ? "'" + value : value;
  const quantity = (value) => /^(\d{1,2}) × /.exec(value)?.[1];
  const money = (value) => /^\d+,\d{2} €$/.test(value) ? Number(value.replace(",", ".").slice(0, -2)) : NaN;
  const reference = field("Referencia de la reserva") || field("Referencia / concepto de pago");
  const first = field("Nombre") || field("Nombre y apellidos");
  const email = field("Email de contacto");
  const quantities = [field("Adultos"), field("Niños"), field("Peques (0 a 3 años)") || field("Menores de 3 años")].map(quantity);
  const young = quantity(field("Jóvenes") || "0 × ");
  const zero = field("Dorsales 0");
  const donation = money(field("Dorsal 0") || "0,00 €");
  const total = money(field("Importe a comprobar"));
  if (!/^CARRERA-\d{4,}$/.test(reference) || !first || !email ||
      quantities.some((value) => value === undefined) || young === undefined || (zero && !/^\d{1,2}$/.test(zero)) ||
      !Number.isFinite(donation) || !Number.isFinite(total)) return null;
  return [reference, safe(first), safe(field("Apellidos")), safe(email), ...quantities.map(Number), donation, total, Number(young), zero ? Number(zero) : ""];
}

function estadoReserva(ids, labels, total, previousStatus) {
  const applied = ids.map((id) => (labels.get(id) || "").split("/").pop().toLowerCase());
  const states = ESTADOS.slice().reverse().filter((state) => applied.includes(state.toLowerCase()));
  return states.find((state) => state !== previousStatus) ?? states[0] ??
    (total === 0 ? "Listo para recoger" : "Pendiente de pago");
}

function estadoSincronizado(sheetStatus, gmailStatus, previousStatus) {
  if (previousStatus && sheetStatus !== previousStatus && ESTADOS.includes(sheetStatus)) return sheetStatus;
  return gmailStatus;
}

function ajustarEtiqueta(thread, applied, statusLabels, status) {
  const target = statusLabels.get(status);
  if (!target) throw new Error("Falta la etiqueta de Gmail " + status + ".");
  const addLabelIds = applied.includes(target) ? [] : [target];
  const removeLabelIds = [...statusLabels.values()].filter((id) => id !== target && applied.includes(id));
  if (addLabelIds.length || removeLabelIds.length) {
    Gmail.Users.Threads.modify({ addLabelIds, removeLabelIds }, "me", thread);
  }
}
