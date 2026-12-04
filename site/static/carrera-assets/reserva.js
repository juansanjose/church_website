const form = document.getElementById("race-form");
const quantities = [...form.querySelectorAll("[data-price]")];
const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR", minimumFractionDigits: 0 });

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

function connectReservation(form, prefix, buildOrder) {
  const submit = form.querySelector('[type="submit"]');
  const submitLabel = document.getElementById(prefix + "-submit-label");
  const error = document.getElementById(prefix + "-error");
  const status = document.getElementById(prefix + "-saved");
  const idleLabel = submitLabel.textContent;
  let previousPayload;
  let requestId;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    let order;
    try {
      order = buildOrder(Object.fromEntries(new FormData(form)));
    } catch (failure) {
      error.textContent = failure.message;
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
        sessionStorage.setItem("carrera-reservation", JSON.stringify({ ...result, firstName: result.firstName ?? order.nombre.trim() }));
        location.assign("/carrera-solidaria/gracias/");
      } catch {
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
        submitLabel.textContent = idleLabel;
      }
    }
  });
  submit.disabled = false;
}

connectReservation(form, "race", (order) => {
  if (!quantities.some((row) => Number(order[row.dataset.category]) > 0)) {
    throw new Error("Selecciona al menos un dorsal.");
  }
  return order;
});

if (new URLSearchParams(location.search).get("dorsal") === "0") {
  form.elements.namedItem("dorsal_cero").value = 1;
}
updateTotal();

const donationForm = document.getElementById("donation-form");
if (donationForm) {
  const customAmount = document.getElementById("donation-otro");
  const customField = document.getElementById("donation-other");
  const amountOptions = donationForm.elements.namedItem("importe_op");
  function updateDonationAmount() {
    const custom = amountOptions.value === "otro";
    customField.classList.toggle("is-on", custom);
    customAmount.disabled = !custom;
    customAmount.required = custom;
  }

  for (const option of amountOptions) option.addEventListener("change", updateDonationAmount);
  updateDonationAmount();
  connectReservation(donationForm, "donation", ({ nombre, email, privacy, website, importe_op, importe_otro }) => {
    const names = nombre.trim().match(/^(\S+)\s+(.+)$/);
    if (!names) throw new Error("Escribe tu nombre y apellidos.");
    return {
      nombre: names[1], apellidos: names[2], email, privacy, website,
      adultos: "0", jovenes: "0", ninos: "0", menores: "0",
      donation_cents: Number(importe_op === "otro" ? importe_otro : importe_op) * 100,
    };
  });
}
