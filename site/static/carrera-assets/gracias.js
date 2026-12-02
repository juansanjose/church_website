let reservation;
try {
  reservation = JSON.parse(sessionStorage.getItem("carrera-reservation"));
} catch {
  // The page may be opened independently or with storage disabled.
}

if (!/^CARRERA-\d{4,}$/.test(reservation?.reference ?? "") ||
    !Number.isSafeInteger(reservation?.total_cents) || reservation.total_cents < 0) {
  document.getElementById("sin-reserva").hidden = false;
} else {
  const { payment_concept: paymentConcept, total_cents: cents, dorsal_cero: donation, firstName } = reservation;
  document.getElementById("confirmacion").hidden = false;
  if (typeof firstName === "string" && firstName) document.getElementById("nombre").textContent = ", " + firstName;
  const concept = document.getElementById("concepto");
  if (typeof paymentConcept === "string" && paymentConcept) concept.textContent = paymentConcept;
  document.getElementById("importe").textContent = new Intl.NumberFormat("es-ES", {
    style: "currency", currency: "EUR",
  }).format(cents / 100);
  document.body.classList.toggle("es-cero", donation === true);
  if (cents === 0) {
    document.body.classList.add("sin-pago");
    document.getElementById("paso-pago").hidden = true;
    document.getElementById("reserva-gratuita").hidden = false;
    document.getElementById("numero-recogida").textContent = "1";
    document.getElementById("numero-carrera").textContent = "2";
  }

  for (const button of document.querySelectorAll("[data-copiar], #copiarConcepto")) {
    const label = button.textContent;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copiar ?? concept.textContent);
        button.textContent = "¡Copiado!";
      } catch {
        button.textContent = "Copia el dato manualmente";
      }
      setTimeout(() => { button.textContent = label; }, 1500);
    });
  }

  const shareUrl = new URL("/carrera-solidaria/", location.origin);
  document.getElementById("whatsapp").href += encodeURIComponent(
    "¡Te invito a la Carrera Solidaria de la Parroquia San Pablo de la Cruz! Domingo 13 de diciembre, 10:00 h. Todo lo recaudado va a Cáritas parroquial. Inscríbete aquí: " + shareUrl,
  );
}
