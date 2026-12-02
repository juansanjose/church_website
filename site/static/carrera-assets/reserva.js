const form = document.getElementById("race-form");
const submit = form.querySelector('[type="submit"]');
const submitLabel = document.getElementById("race-submit-label");
const error = document.getElementById("race-error");
const quantities = [...form.querySelectorAll("[data-price]")];
const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR", minimumFractionDigits: 0 });
let previousPayload;
let requestId;

function updateTotal() {
  let cents = 0;
  for (const row of quantities) {
    const input = row.querySelector("input");
    row.querySelector("output").value = input.value;
    const quantity = Number(input.value);
    document.getElementById("cantidad-" + row.dataset.category).textContent = quantity;
    if (!Number(row.dataset.price)) continue;
    const subtotal = quantity * Number(row.dataset.price);
    document.getElementById("subtotal-" + row.dataset.category).textContent = euros.format(subtotal);
    cents += subtotal * 100;
  }
  const total = euros.format(cents / 100);
  document.getElementById("race-total").value = total;
  document.getElementById("race-form-total").value = total;
}

for (const row of quantities) {
  const input = row.querySelector("input");
  for (const button of row.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      input.value = Math.max(0, Math.min(Number(input.max), Number(input.value) + Number(button.dataset.step)));
      updateTotal();
    });
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  error.hidden = true;
  const order = Object.fromEntries(new FormData(form));
  if (!quantities.some((row) => Number(order[row.dataset.category]) > 0)) {
    error.textContent = "Selecciona al menos un dorsal.";
    error.hidden = false;
    return;
  }

  const payload = JSON.stringify(order);
  if (payload !== previousPayload) {
    requestId = crypto.randomUUID();
    previousPayload = payload;
  }
  const controls = [...form.elements].filter((field) => !field.disabled && field.tagName !== "FIELDSET");
  controls.forEach((field) => { field.disabled = true; });
  submitLabel.textContent = "Enviando…";
  let saved = false;
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...order, request_id: requestId }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "No se pudo enviar la reserva.");
    saved = true;
    try {
      sessionStorage.setItem("carrera-reservation", JSON.stringify({ ...result, firstName: order.nombre.trim() }));
      location.assign("/carrera-familiar-solidaria/gracias/");
    } catch {
      const status = document.getElementById("race-saved");
      status.textContent = "Reserva recibida. Referencia: " + result.reference + ". Importe: " + euros.format(result.total_cents / 100) + ".";
      status.hidden = false;
      submitLabel.textContent = "Reserva recibida";
    }
  } catch (failure) {
    error.textContent = failure instanceof SyntaxError || failure instanceof TypeError
      ? "No se pudo conectar. Vuelve a intentar con los mismos datos."
      : failure.message;
    error.hidden = false;
  } finally {
    if (!saved) {
      controls.forEach((field) => { field.disabled = false; });
      submitLabel.textContent = "Reservar mis dorsales";
    }
  }
});
submit.disabled = false;
if (new URLSearchParams(location.search).get("dorsal") === "0") {
  form.elements.namedItem("dorsal_cero").value = 1;
}
updateTotal();
