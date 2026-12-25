export type InvoiceProfile = {
  logo?: string;
  registration?: string;
  email?: string;
  footer?: string;
  service?: string;
  taxes?: { label: string; rate: number }[];
};
export interface Settings {
  invoice?: InvoiceProfile;
  delayMinutes?: number | null;
  name: string;
  address: string;
  contact: string;
  currency: string;
  tax: number;
  charge: number;
  methods: string;
  base: string;
}
export interface Group {
  id: number;
  name: string;
  position: number;
  active: number;
}
export interface Seat {
  paused: number;
  id: number;
  floor: number;
  name: string;
  active: number;
  token: string;
}
export const maxPhotoBytes = 8 * 1024 * 1024;
export type Choice = {
  group: string;
  name: string;
  price: number;
  cost?: number | null;
};
export interface Dish extends Group {
  options?: Choice[];
  category: number;
  price: number;
  description: string;
  image: string;
  cost?: number | null;
}
export type Wifi = {
  stableUrl: string;
  ipUrl: string;
  available: boolean;
  lastCheck?: { time: number; result: string };
};
export type Role = "owner" | "cashier" | "kitchen";
export type Catalog = {
  role: Role;
  login: string;
  wifi?: Wifi;
  settings: Settings;
  floors: Group[];
  tables: Seat[];
  categories: Group[];
  dishes: Dish[];
};
export const money = (n: number, c = "INR") =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: c,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n / 100);
export function minor(s: string) {
  if (!/^\d+(\.\d{1,2})?$/.test(s))
    throw Error(
      "Use a positive amount or zero, with up to two decimal places.",
    );
  const [whole, part = ""] = s.split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0"));
}
export interface Product {
  dish: number;
  name: string;
  qty: number;
  amount: number;
  cost: number | null;
}
export type Period = {
  from: string;
  to: string;
  zone: string;
  currency: string;
  days: Pick<
    Report,
    | "day"
    | "count"
    | "sales"
    | "paid"
    | "unpaid"
    | "expense"
    | "net"
    | "gross"
    | "subtotal"
    | "discount"
    | "tax"
    | "charge"
    | "voidTotal"
    | "closed"
  >[];
  totals: {
    subtotal: number;
    discount: number;
    tax: number;
    charge: number;
    count: number;
    sales: number;
    paid: number;
    unpaid: number;
    voidTotal: number;
    voidCount: number;
    expense: number | null;
    gross: number | null;
    net: number | null;
  };
  payments: Record<string, number>;
  products: Product[];
  hours: number[];
  revision: string;
};
export interface Report {
  day: string;
  zone: string;
  currency: string;
  count: number;
  sales: number;
  paid: number;
  unpaid: number;
  subtotal: number;
  discount: number;
  tax: number;
  charge: number;
  payments: Record<string, number>;
  editing?: number;
  products: Product[];
  gross: number | null;
  expense: number | null;
  net: number | null;
  bills: Order[];
  cancelled?: Order[];
  voidTotal?: number;
  closed?: number;
  author?: string;
  revision: string;
  today: string;
  latest?: { status: string; filename: string; error: string | null };
}
export const transitions: Record<string, string> = {
  sent: "accepted",
  accepted: "preparing",
  preparing: "ready",
  ready: "completed",
};
export type Progress = {
  month: string;
  count: number;
  today: boolean;
  next: number;
  eligible: boolean;
  blocked?: number;
};
export type MenuData = {
  loyalty?: { enabled: boolean; progress: Progress | null };
  paused: number;
  history: {
    id: number;
    token: string;
    paid: number | null;
    created: number;
    total: number;
    status: string;
  }[];
  floorName: string;
  tableName: string;
  settings: Pick<Settings, "name" | "tax" | "charge" | "currency">;
  categories: Group[];
  dishes: Dish[];
};
export function details(
  l: Pick<Line, "choices" | "itemNote">,
  currency?: string,
) {
  return [
    ...(l.choices ?? []).map(
      (o) =>
        o.group +
        " · " +
        o.name +
        (currency && o.price ? " (+" + money(o.price, currency) + ")" : ""),
    ),
    l.itemNote,
  ]
    .filter(Boolean)
    .join(" / ");
}
export type Line = {
  choices?: Choice[];
  itemNote?: string;
  dish: number;
  name: string;
  qty: number;
  price: number;
  amount: number;
};
export type Order = ReturnType<typeof totals> & {
  closed?: boolean;
  discount?: number;
  reward?: boolean;
  loyalty?: Progress | null;
  paymentVersion?: number;
  cancellation?: { at: number; by: string; reason: string };
  receipt?: {
    cashier?: string | null;
    paidAt?: string | null;
    handedOverAt?: string | null;
    seller: Pick<
      Settings,
      "name" | "address" | "contact" | "invoice" | "tax" | "charge"
    >;
    time: string;
  };
  id: number;
  status: string;
  floorName: string;
  tableName: string;
  notes: string;
  created: number;
  deadline: number;
  items: Line[];
  currency: string;
  number: string | null;
  paid: number | null;
  method: string | null;
  issued: number | null;
};
export type Tracking = {tableToken?:string;
  order: Order;
  now: number;
  expires?: number;
  supportsSendNow?: boolean;
};
export function totals(subtotal: number, s: Pick<Settings, "tax" | "charge">) {
  const percent = (bps: number) =>
    Number((BigInt(subtotal) * BigInt(bps) + 5000n) / 10000n);
  const tax = percent(s.tax),
    charge = percent(s.charge);
  return { subtotal, tax, charge, total: subtotal + tax + charge };
}

export function invoiceLines(
  s: Pick<Settings, "tax" | "charge" | "invoice">,
  subtotal: number,
) {
  const lines: { label: string; amount: number }[] = [];
  let cumulative = 0,
    previous = 0;
  for (const t of s.invoice?.taxes ?? [{ label: "Tax", rate: s.tax }]) {
    if (!t.rate) continue;
    cumulative += t.rate;
    const amount = totals(subtotal, { tax: cumulative, charge: 0 }).tax;
    lines.push({
      label: t.label + " (" + t.rate / 100 + "%)",
      amount: amount - previous,
    });
    previous = amount;
  }
  if (s.charge)
    lines.push({
      label:
        (s.invoice?.service || "Service charge") + " (" + s.charge / 100 + "%)",
      amount: totals(subtotal, s).charge,
    });
  return lines;
}
