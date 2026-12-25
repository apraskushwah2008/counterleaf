const byId = (id) => document.getElementById(id);
const notice = byId("notice"),
  credentials = byId("credentials"),
  dashboard = byId("dashboard"),
  logout = byId("logout");
async function api(path, data) {
  const r = await fetch(
    "/platform/" + path,
    data
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : {},
  );
  const value = await r.json();
  if (!r.ok) {
    if (r.status === 401) show(false);
    throw Error(value.error);
  }
  return value;
}
function show(on) {
  credentials.hidden = on;
  dashboard.hidden = logout.hidden = !on;
}
function handle(element, action) {
  const form = element.tagName === "FORM";
  element.addEventListener(form ? "submit" : "click", async (e) => {
    e.preventDefault();
    notice.textContent = "";
    const button = form ? element.querySelector("button") : element;
    button.disabled = true;
    try {
      await action(form ? Object.fromEntries(new FormData(element)) : null);
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}
function node(parent, tag, text) {
  const child = document.createElement(tag);
  child.textContent = text;
  parent.append(child);
  return child;
}
function adminPanel(card, r, path, owner) {
  const panel = node(card, "details", "");
  panel.className = "admin-panel";
  const title = owner ? "Reset password" : "Create restaurant admin";
  node(panel, "summary", owner ? title + " · " + owner.login : title);
  node(
    panel,
    "p",
    owner
      ? "Changing this password signs this owner out on all devices."
      : "Create the first owner directly. This cancels any pending invitation. No email will be sent.",
  );
  const form = node(panel, "form", "");
  function input(label, key, type = "text", max = 256) {
    const field = node(node(form, "label", label), "input", "");
    field.type = type;
    field.name = key;
    field.required = true;
    field.maxLength = max;
    field.autocomplete = type === "password" ? "new-password" : "off";
    return field;
  }
  if (!owner) {
    input("Admin name", "name", "text", 80);
    input("Email address", "adminEmail", "email", 254);
    input("Username", "username", "text", 64);
  }
  input("New password · 12–256 characters", "newPass", "password").minLength =
    12;
  input("Confirm password", "confirmPassword", "password").minLength = 12;
  if (owner)
    input(
      "Your Super Admin password",
      "operatorPassword",
      "password",
    ).autocomplete = "current-password";
  const error = node(form, "span", "");
  error.setAttribute("role", "alert");
  node(form, "button", owner ? "Reset password" : "Create admin");
  panel.addEventListener("toggle", () => {
    if (!panel.open) {
      form.reset();
      error.textContent = "";
    }
  });
  handle(form, async (data) => {
    error.textContent = "";
    if (data.newPass !== data.confirmPassword) {
      error.textContent = "Passwords do not match.";
      return;
    }
    if (
      owner &&
      !confirm(
        "Reset the password for " +
          owner.login +
          " at " +
          r.name +
          " and sign them out?",
      )
    )
      return;
    try {
      await api(path + "/admin", {
        action: owner ? "reset" : "create",
        login: owner?.login ?? data.username,
        name: data.name,
        email: data.adminEmail,
        password: data.newPass,
        confirmPassword: data.confirmPassword,
        operatorPassword: data.operatorPassword,
      });
    } catch (e) {
      error.textContent = e.message;
      return;
    }
    form.reset();
    await refresh();
    notice.textContent =
      r.name +
      (owner
        ? " · Password reset. The owner can now sign in again."
        : " · Admin created. Use the restaurant login link below.");
  });
}
async function refresh() {
  const rows = await api("restaurants");
  show(true);
  const list = byId("restaurants");
  list.replaceChildren();
  if (!rows.length) node(list, "p", "Add the first restaurant to begin.");
  for (const r of rows) {
    const path = "restaurants/" + r.slug,
      card = node(list, "article", "");
    node(card, "h2", r.name);
    node(
      card,
      "p",
      [
        r.slug,
        r.contact,
        r.zone,
        r.status,
        r.accounts + " accounts",
        r.owner ? "Admin configured" : "Setup pending",
      ]
        .filter(Boolean)
        .join(" · "),
    );
    const active = r.status === "active";
    const button = node(card, "button", active ? "Suspend" : "Reactivate");
    handle(button, async () => {
      if (!confirm(button.textContent + " " + r.name + "?")) return;
      await api(path + "/status", { active: !active });
      await refresh();
    });
    button.className = "status-action";
    if (!active) continue;
    const link = node(card, "a", "Restaurant login · " + r.slug);
    link.href = r.staffUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    for (const owner of r.owners) {
      node(
        card,
        "p",
        [owner.name, owner.email, "Username · " + owner.login]
          .filter(Boolean)
          .join(" · "),
      );
      adminPanel(card, r, path, owner);
    }
    if (r.owner) continue;
    adminPanel(card, r, path);
    node(card, "h3", "Alternative setup by invitation");
    if (r.invite)
      node(
        card,
        "p",
        (r.invite.delivery === "cli"
          ? "No email sent. Use Create restaurant admin above or finish in the terminal."
          : r.invite.delivery === "sent"
            ? "Invitation submitted to email provider."
            : "Delivery unconfirmed.") +
          " Expires " +
          new Date(r.invite.expires).toLocaleString(),
      );
    const form = node(card, "form", ""),
      label = node(form, "label", "First admin email"),
      input = node(label, "input", "");
    input.type = "email";
    input.name = "email";
    input.required = true;
    node(form, "button", r.invite ? "Replace invitation" : "Invite admin");
    handle(form, async (data) => {
      await api(path + "/invite", data);
      await refresh();
    });
  }
}
if (location.pathname === "/activate") {
  const [slug, code] = location.hash.slice(1).split("/");
  history.replaceState(null, "", "/activate");
  credentials.querySelector("h1").textContent = "Create admin account";
  credentials.querySelector("button").textContent = "Set password";
  credentials.elements.password.autocomplete = "new-password";
  credentials.hidden = false;
  handle(credentials, async (data) => {
    await api("accept", { ...data, slug, code });
    credentials.reset();
    credentials.hidden = true;
    notice.textContent =
      "Account created. Sign in at your restaurant’s staff page.";
  });
} else {
  handle(credentials, async (data) => {
    await api("login", data);
    credentials.reset();
    await refresh();
  });
  handle(logout, async () => {
    await api("logout", {});
    location.reload();
  });
  handle(byId("create"), async (data) => {
    await api("restaurants", data);
    byId("create").reset();
    byId("create").parentElement.open = false;
    await refresh();
  });
  refresh().catch(() => show(false));
}
