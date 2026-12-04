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

function onOpen() {
  SpreadsheetApp.getUi().createMenu("Carrera")
    .addItem("Sincronizar ahora", "sincronizarReservas")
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
  if (range.getRow() >= 2 && range.getColumn() === COLUMNA_ENVIAR_PAGO &&
      range.getLastRow() === range.getRow() && range.getLastColumn() === range.getColumn() &&
      (event.value === "TRUE" || event.value === true)) confirmarPago(range);
}

function confirmarPago(selection) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    selection.uncheck().setNote("La hoja está sincronizando. Marca la casilla de nuevo.");
    return;
  }
  try {
    const sheet = selection.getSheet();
    const row = selection.getRow();
    const sent = sheet.getRange(row, COLUMNA_PAGO_ENVIADO);
    if (!sent.isBlank() || selection.getValue() !== true) return;
    const [reference, , first, last, rawEmail, adults, young, children, infants, zero, donation, total, status] =
      sheet.getRange(row, 1, 1, COLUMNA_ESTADO).getValues()[0];
    const email = String(rawEmail).replace(/^'(?=[=+@-])/, "");
    if (!/^CARRERA-\d{4,}$/.test(reference) ||
        !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email) ||
        !Number.isFinite(total) || total <= 0 || !ESTADOS.slice(1).includes(status)) {
      selection.uncheck().setNote("Comprueba el correo y marca la reserva como Pagado antes de enviar.");
      return;
    }
    if (Gmail.Users.getProfile("me").emailAddress.toLowerCase() !== CORREO_PARROQUIA) {
      throw new Error("El envío debe realizarse desde el correo de la parroquia.");
    }
    const id = `pago.${reference.toLowerCase()}@sanpablodelacruz.com`;
    const existing = Gmail.Users.Messages.list("me", { q: "in:sent rfc822msgid:" + id, maxResults: 1 });
    if (!existing.messages?.length) {
      const money = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
      const name = [first, last].filter(Boolean).join(" ");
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
    lock.releaseLock();
  }
}

function sincronizarGmail() {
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
    const lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      sheet.getRange(2, 1, lastRow - 1, COLUMNA_GMAIL).getValues().forEach((values, index) => {
        existing.set(values[0], {
          row: index + 2, status: values[COLUMNA_ESTADO - 1], gmailStatus: values[COLUMNA_GMAIL - 1],
          young: values[COLUMNA_JOVENES - 1], zero: values[COLUMNA_CANTIDAD_DORSAL_0 - 1],
        });
      });
    }
    if (soloSiHayCambios === true && historyId && historyId === properties.getProperty(HISTORIAL_GMAIL) &&
        ![...existing.values()].some(({ status, gmailStatus }) => status !== gmailStatus)) return;
    const labels = new Map((Gmail.Users.Labels.list("me").labels || []).map(({ id, name }) => [id, name]));
    const statusLabels = new Map([...labels].filter(([, name]) => ESTADOS.includes(name)).map(([id, name]) => [name, id]));
    let pageToken;
    const imported = [];
    do {
      const result = Gmail.Users.Threads.list("me", { q: "from:" + sender + " subject:CARRERA", maxResults: 100, pageToken });
      for (const { id } of result.threads || []) {
        const thread = Gmail.Users.Threads.get("me", id, { format: "full" });
        for (const message of thread.messages || []) {
          const header = (name) => (message.payload.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
          const from = header("from").trim().match(/<([^<>]+)>$|^([^<>\s]+)$/);
          const subject = header("subject");
          if ((from?.[1] || from?.[2] || "").toLowerCase() !== sender || !/^\[Carrera\] CARRERA-\d{4,} \|/.test(subject)) continue;
          const body = cuerpoTexto(message.payload);
          const reservation = leerReserva(body);
          if (!reservation || !subject.startsWith("[Carrera] " + reservation[0] + " |")) continue;
          const messageLabels = message.labelIds || [];
          const previous = existing.get(reservation[0]);
          const status = estadoReserva(messageLabels, labels, reservation[8], previous?.gmailStatus);
          const [reference, first, last, email, adults, children, infants, donation, total, young, zero] = reservation;
          if (previous) {
            if (previous.row) {
              const next = estadoSincronizado(previous.status, status, previous.gmailStatus);
              ajustarEtiqueta(id, messageLabels, statusLabels, next);
              if (previous.status !== next) sheet.getRange(previous.row, COLUMNA_ESTADO).setValue(next);
              if (previous.gmailStatus !== next) sheet.getRange(previous.row, COLUMNA_GMAIL).setValue(next);
              if (young !== previous.young) sheet.getRange(previous.row, COLUMNA_JOVENES).setValue(young);
              if (zero !== previous.zero) sheet.getRange(previous.row, COLUMNA_CANTIDAD_DORSAL_0).setValue(zero);
              existing.set(reservation[0], {});
            }
            continue;
          }
          ajustarEtiqueta(id, messageLabels, statusLabels, status);
          imported.push([
            reference, new Date(Number(message.internalDate)), first, last, email,
            adults, young, children, infants, zero, donation, total, status,
            "https://mail.google.com/mail/u/0/#all/" + id, status,
          ]);
          existing.set(reference, {});
        }
      }
      pageToken = result.nextPageToken;
    } while (pageToken);
    if (imported.length) {
      const firstRow = sheet.getLastRow() + 1;
      sheet.getRange(firstRow, 1, imported.length, COLUMNA_GMAIL).setValues(imported);
      sheet.getRange(firstRow, 2, imported.length, 1).setNumberFormat("dd/MM/yyyy HH:mm");
      sheet.getRange(firstRow, COLUMNA_IMPORTES, imported.length, 2).setNumberFormat('0.00 "€"');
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
  visible.setWrap(false);
  SpreadsheetApp.flush();
  sheet.autoResizeColumns(1, lastColumn);
  for (let column = 1; column <= lastColumn; column++) {
    if (column === COLUMNA_GMAIL) continue;
    sheet.setColumnWidth(column, Math.min(sheet.getColumnWidth(column) + 12, 420));
  }
  visible.setWrap(true);
  SpreadsheetApp.flush();
  sheet.autoResizeRows(1, reservationCount + 1);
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
