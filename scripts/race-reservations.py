"""Accept race reservations and send the parish notification from a durable outbox."""

import json
import logging
import os
import re
import smtplib
import sqlite3
import ssl
import threading
from contextlib import closing
from email.message import EmailMessage
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import time
from uuid import UUID

PARISH_EMAIL = "sanpablodelacruz.madrid@gmail.com"
API_PATH = "/api/carrera/reservas"
CATEGORIES = (
    ("adultos", "Adultos", 1500),
    ("jovenes", "Jóvenes", 1000),
    ("ninos", "Niños", 500),
    ("menores", "Menores de 3 años", 0),
)
BUSY = "Hay muchas solicitudes. Inténtalo de nuevo en un minuto."
DORSAL_CERO_CENTS = 1500


class InvalidOrder(ValueError):
    pass


def amount(cents):
    return f"{cents // 100},{cents % 100:02d} €"


def reference(order):
    return f"CARRERA-{order['id']:04d}"


def payment_concept(order):
    return f"Carrera {order['nombre']} {order['apellidos']}"


def parse_order(data):
    if not isinstance(data, dict) or data.get("website"):
        raise InvalidOrder("Revisa los datos de la reserva.")
    if data.get("privacy") != "yes":
        raise InvalidOrder("Confirma que has leído la política de privacidad.")
    order = {}
    for field, limit in (("nombre", 80), ("apellidos", 100), ("email", 254)):
        value = data.get(field)
        if not isinstance(value, str) or not 1 <= len(value.strip()) <= limit:
            raise InvalidOrder("Completa el nombre, los apellidos y el correo electrónico.")
        if any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in value):
            raise InvalidOrder("Revisa los datos de contacto.")
        order[field] = value.strip()
    if not re.fullmatch(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", order["email"]):
        raise InvalidOrder("Introduce un correo electrónico válido.")
    try:
        order["request_id"] = str(UUID(data["request_id"]))
    except (AttributeError, KeyError, TypeError, ValueError):
        raise InvalidOrder("Vuelve a cargar la página e inténtalo de nuevo.") from None

    for field, _, _ in CATEGORIES:
        value = data.get(field, "0" if field == "jovenes" else None)
        if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,2}", value):
            raise InvalidOrder("Introduce una cantidad entre 0 y 99 en cada categoría.")
        order[field] = int(value)
    participants = sum(order[field] for field, _, _ in CATEGORIES)
    count = data.get("dorsal_cero")
    if "dorsal_cero" in data:
        if not isinstance(count, str) or not re.fullmatch(r"[0-9]{1,2}", count):
            raise InvalidOrder("Introduce una cantidad entre 0 y 99 para el Dorsal 0.")
        count = int(count)
        donation = count * DORSAL_CERO_CENTS
    else:
        # Older open forms submit a donation amount and can still retry their original order.
        donation = data.get("donation_cents", 0)
        if type(donation) is not int or not 0 <= donation <= 999999 or (donation and participants):
            raise InvalidOrder("Introduce un importe válido para el Dorsal 0.")
    if not (participants or donation):
        raise InvalidOrder("Selecciona al menos un dorsal.")
    order["donation_cents"] = donation
    order["dorsales_cero"] = count
    order["total_cents"] = donation + sum(order[field] * price for field, _, price in CATEGORIES)
    return order


def initialize(database):
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS reservations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT UNIQUE NOT NULL,
                nombre TEXT NOT NULL,
                apellidos TEXT NOT NULL,
                email TEXT NOT NULL,
                adultos INTEGER NOT NULL,
                jovenes INTEGER NOT NULL DEFAULT 0,
                ninos INTEGER NOT NULL,
                menores INTEGER NOT NULL,
                donation_cents INTEGER NOT NULL DEFAULT 0,
                dorsales_cero INTEGER,
                total_cents INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                email_sent INTEGER,
                next_attempt INTEGER NOT NULL DEFAULT 0,
                receipt_sent INTEGER,
                receipt_next_attempt INTEGER
            )
        """)
        columns = {column[1] for column in connection.execute("PRAGMA table_info(reservations)")}
        if "donation_cents" not in columns:
            connection.execute("ALTER TABLE reservations ADD COLUMN donation_cents INTEGER NOT NULL DEFAULT 0")
        if "jovenes" not in columns:
            connection.execute("ALTER TABLE reservations ADD COLUMN jovenes INTEGER NOT NULL DEFAULT 0")
        if "dorsales_cero" not in columns:
            connection.execute("ALTER TABLE reservations ADD COLUMN dorsales_cero INTEGER")
        if "receipt_sent" not in columns:
            connection.execute("ALTER TABLE reservations ADD COLUMN receipt_sent INTEGER")
        if "receipt_next_attempt" not in columns:
            connection.execute("ALTER TABLE reservations ADD COLUMN receipt_next_attempt INTEGER")


def save_order(database, order):
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.row_factory = sqlite3.Row
        connection.execute("BEGIN IMMEDIATE")
        existing = connection.execute(
            "SELECT * FROM reservations WHERE request_id = ?", (order["request_id"],)
        ).fetchone()
        if existing:
            if any(existing[field] != value for field, value in order.items()):
                return 409, {"error": "La referencia de envío ya está asociada a otra reserva."}
            return 200, existing
        now = int(time())
        recent = connection.execute(
            "SELECT COUNT(*) FROM reservations WHERE created_at > ?", (now - 60,)
        ).fetchone()[0]
        if recent >= 40:
            return 429, {"error": BUSY}
        inserted = connection.execute("""
            INSERT INTO reservations
                (request_id, nombre, apellidos, email, adultos, jovenes, ninos, menores, donation_cents, dorsales_cero, total_cents, created_at, receipt_next_attempt)
            VALUES (:request_id, :nombre, :apellidos, :email, :adultos, :jovenes, :ninos, :menores, :donation_cents, :dorsales_cero, :total_cents, :created_at, 0)
        """, {**order, "created_at": now})
        return 201, connection.execute(
            "SELECT * FROM reservations WHERE id = ?", (inserted.lastrowid,)
        ).fetchone()


def make_message(order, sender):
    ref = reference(order)
    name = f"{order['nombre']} {order['apellidos']}"
    total = amount(order["total_cents"])
    free = order["total_cents"] == 0
    message = EmailMessage()
    message["From"] = sender
    message["To"] = PARISH_EMAIL
    message["Subject"] = f"[Carrera] {ref} | {name} | {total}" + (" | Sin pago" if free else "")
    message["Date"] = formatdate(order["created_at"], usegmt=True)
    message["Message-ID"] = f"<{order['request_id']}.carrera@sanpablodelacruz.com>"
    lines = [
        "RESERVA DE DORSALES",
        "",
        f"Referencia de la reserva: {ref}",
        f"Concepto de pago: {payment_concept(order) if not free else 'Sin pago'}",
        f"Estado al recibir la reserva: {'Sin pago' if free else 'Pendiente de pago'}",
        "",
        f"Nombre y apellidos: {name}",
        f"Nombre: {order['nombre']}",
        f"Apellidos: {order['apellidos']}",
        f"Email de contacto: {order['email']}",
        "",
    ]
    for field, label, price in CATEGORIES:
        quantity = order[field]
        if field == "menores" and order["dorsales_cero"] is not None:
            label = "Peques (0 a 3 años)"
        lines.append(f"{label}: {quantity} × {amount(price)} = {amount(quantity * price)}")
    lines.append(f"Dorsal 0: {amount(order['donation_cents'])}")
    if order["dorsales_cero"] is not None:
        lines.append(f"Dorsales 0: {order['dorsales_cero']}")
    lines.extend(("", f"Importe a comprobar: {total}"))
    if order["dorsales_cero"] is not None:
        # Preserve the old Sheets import while the parish's Apps Script is updated.
        lines.extend((
            "",
            "Campo para la importación anterior (mismo recuento de Peques de 0 a 3 años):",
            f"Menores de 3 años: {order['menores']} × 0,00 € = 0,00 €",
        ))
    message.set_content("\n".join(lines))
    return message


def make_receipt(order, sender):
    message = EmailMessage()
    message["From"] = sender
    message["To"] = order["email"]
    message["Reply-To"] = PARISH_EMAIL
    message["Subject"] = f"Reserva recibida · {reference(order)}"
    message["Message-ID"] = f"<{order['request_id']}.recibo.carrera@sanpablodelacruz.com>"
    lines = [f"Hola, {order['nombre']}:",
             "", "Hemos recibido tu reserva para la Carrera Familiar Solidaria.", ""]
    lines.extend(f"{label if field != 'menores' else 'Peques'}: {order[field]}"
                 for field, label, _ in CATEGORIES if order[field])
    if order["donation_cents"]:
        lines.append(f"Dorsal 0: {amount(order['donation_cents'])}")
    lines.extend(("", f"Total: {amount(order['total_cents'])}"))
    if order["total_cents"]:
        lines.extend((
            "El pago está pendiente.",
            f"Concepto para Bizum o transferencia: {payment_concept(order)}",
            "Consulta los datos de Bizum y transferencia en el enlace de la carrera.",
            "También puedes pagar en la secretaría de la parroquia.",
        ))
    else:
        lines.append("No tienes que hacer ningún pago.")
    lines.extend(("", "https://www.sanpablodelacruz.com/carrera-solidaria/",
                  "", "Parroquia San Pablo de la Cruz"))
    message.set_content("\n".join(lines))
    return message


def deliver_pending(connection, smtp, security, *, receipt):
    sent = "receipt_sent" if receipt else "email_sent"
    next_attempt = "receipt_next_attempt" if receipt else "next_attempt"
    order = connection.execute(f"""
        SELECT * FROM reservations
        WHERE {sent} IS NULL AND {next_attempt} <= ? ORDER BY id LIMIT 1
    """, (int(time()),)).fetchone()
    if not order:
        return False
    build_message = make_receipt if receipt else make_message
    try:
        with smtplib.SMTP_SSL(smtp["host"], smtp["port"], timeout=15, context=security) as mail:
            mail.login(smtp["user"], smtp["password"])
            mail.send_message(build_message(order, smtp["sender"]))
            connection.execute(f"UPDATE reservations SET {sent} = ? WHERE id = ?",
                               (int(time()), order["id"]))
            connection.commit()
    except (OSError, smtplib.SMTPException, ValueError) as failure:
        logging.warning("Could not deliver race %s (%s). Retrying in 10 minutes.",
                        "receipt" if receipt else "notification", type(failure).__name__)
        with connection:
            connection.execute(f"UPDATE reservations SET {next_attempt} = ? WHERE id = ?",
                               (int(time()) + 600, order["id"]))
    return True


def send_notifications(database, smtp, signal):
    security = ssl.create_default_context()
    while True:
        signal.clear()
        try:
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.row_factory = sqlite3.Row
                notified = deliver_pending(connection, smtp, security, receipt=False)
                receipted = deliver_pending(connection, smtp, security, receipt=True)
                if notified or receipted:
                    continue
        except sqlite3.Error:
            logging.exception("Could not check pending race notifications")
        signal.wait(timeout=60)


class ReservationHandler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def reply(self, status, result):
        content = json.dumps(result, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ok": True})
        else:
            self.reply(404, {"error": "Ruta no disponible."})

    def do_POST(self):
        if self.path != API_PATH:
            self.reply(404, {"error": "Ruta no disponible."})
            return
        if self.headers.get("Origin") != self.server.origin:
            self.reply(403, {"error": "Envía la reserva desde la página de la parroquia."})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096 or self.headers.get_content_type() != "application/json":
                raise ValueError
            order = parse_order(json.loads(self.rfile.read(size)))
        except InvalidOrder as invalid:
            self.reply(400, {"error": str(invalid)})
            return
        except (ValueError, RecursionError):
            self.reply(400, {"error": "Revisa los datos de la reserva."})
            return

        try:
            status, saved = save_order(self.server.database, order)
        except sqlite3.Error:
            logging.exception("Could not save race reservation")
            self.reply(503, {"error": "No se pudo guardar la reserva. Vuelve a intentarlo."})
            return
        if status >= 400:
            self.reply(status, saved)
            return
        self.server.notification.set()
        self.reply(status, {
            "reference": reference(saved),
            "payment_concept": payment_concept(saved),
            "firstName": saved["nombre"],
            "total_cents": saved["total_cents"],
            "dorsal_cero": saved["donation_cents"] > 0 and not any(saved[field] for field, _, _ in CATEGORIES),
        })


def serve():
    database = Path(os.environ.get("RACE_DATABASE", "/var/lib/church-race/reservations.sqlite3"))
    smtp = {
        "host": os.environ["RACE_SMTP_HOST"],
        "port": int(os.environ.get("RACE_SMTP_PORT", "465")),
        "user": os.environ["RACE_SMTP_USER"],
        "password": os.environ["RACE_SMTP_PASSWORD"],
        "sender": os.environ.get("RACE_SMTP_FROM") or os.environ["RACE_SMTP_USER"],
    }
    if not all(smtp.values()):
        raise ValueError("Configure SMTP for race notification delivery.")
    initialize(database)
    with ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("RACE_PORT", "8091"))),
                             ReservationHandler) as server:
        server.database = database
        server.origin = os.environ.get("RACE_ORIGIN", "https://www.sanpablodelacruz.com")
        server.notification = threading.Event()
        threading.Thread(target=send_notifications, daemon=True,
                         args=(database, smtp, server.notification)).start()
        server.serve_forever()


if __name__ == "__main__":
    serve()
