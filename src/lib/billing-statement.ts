import type { AdminOrderRow } from "@/services/admin-api";
import { deliveryDay } from "../../supabase/functions/_shared/nfe";
import { MONTH_NAMES } from "@/lib/period";

/**
 * Demonstrativo de cobrança: os pedidos marcados de um cliente viram uma
 * página com uma linha por entrega, o total e os dados do Pix. A data de cada
 * linha é a da entrega, a mesma regra da nota agrupada.
 */

export const STATEMENT_PAYMENT = {
  pixLabel: "Chave Pix (celular)",
  pixKey: "(11) 94006-0056",
  holder: "Lucindos Distribuidora de Água",
  cnpj: "61.181.417/0001-92",
};

export type StatementLine = {
  /** aaaa-mm-dd */
  day: string;
  product: string;
  /** null na linha de desconto ou acréscimo do pedido. */
  qty: number | null;
  unitPrice: number | null;
  subtotal: number;
};

export type Statement = {
  lines: StatementLine[];
  total: number;
  /** Nome do produto quando todas as linhas são dele; esconde a coluna Produto. */
  singleProduct: string | null;
  /** Soma das quantidades quando o único produto é galão. */
  gallons: number | null;
  /** Título sugerido: "Fechamento mensal | Outubro de 2026" ou o intervalo. */
  title: string;
  /** Nome do arquivo sem extensão. */
  fileName: string;
  customerName: string;
  /** Pedidos que ficaram de fora por estarem cancelados. */
  cancelled: number;
  /** Problemas que impedem gerar (item sem preço, cliente misturado). */
  problems: string[];
};

const cents = (n: number) => Math.round(n * 100);
const isGallon = (name: string) => /gal[aã]o/i.test(name);

export const brl = (n: number) =>
  n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }).replace(/\u00a0/g, " ");

export const dayBR = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

export function qtyLabel(qty: number, product: string) {
  if (isGallon(product)) return `${qty} ${qty === 1 ? "galão" : "galões"}`;
  return `${qty} un.`;
}

const slug = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");

export function buildStatement(orders: AdminOrderRow[]): Statement {
  const problems: string[] = [];
  const active = orders.filter((o) => o.status !== "cancelado");
  const cancelled = orders.length - active.length;

  const customers = new Map<string, string>();
  for (const o of active) if (o.customers) customers.set(o.customers.id, o.customers.name);
  if (customers.size > 1) problems.push("Os pedidos marcados são de mais de um cliente. Marque os pedidos de um cliente só.");
  if (active.length === 0) problems.push("Nenhum pedido para cobrar: os marcados estão cancelados.");

  // Uma linha por dia, produto e preço: dois pedidos no mesmo dia somam.
  const byKey = new Map<string, StatementLine>();
  for (const o of active) {
    const day = deliveryDay(o);
    let itemsSum = 0;
    for (const it of o.order_items) {
      const product = it.products?.name ?? "Produto";
      if (it.unit_price == null) {
        problems.push(`${product} (entrega de ${dayBR(day)}) está sem preço. Edite o pedido antes de gerar.`);
        continue;
      }
      const price = Number(it.unit_price);
      itemsSum += cents(price * it.qty);
      const key = `${day}|${product}|${cents(price)}`;
      const line = byKey.get(key) ?? { day, product, qty: 0, unitPrice: price, subtotal: 0 };
      line.qty = (line.qty ?? 0) + it.qty;
      line.subtotal = (cents(line.subtotal) + cents(price * it.qty)) / 100;
      byKey.set(key, line);
    }
    // Total do pedido diferente da soma dos itens: desconto ou acréscimo.
    if (o.total_amount != null && o.order_items.every((it) => it.unit_price != null)) {
      const diff = cents(Number(o.total_amount)) - itemsSum;
      if (diff !== 0) {
        const key = `${day}|${diff < 0 ? "Desconto" : "Acréscimo"}|${o.id}`;
        byKey.set(key, { day, product: diff < 0 ? "Desconto" : "Acréscimo", qty: null, unitPrice: null, subtotal: diff / 100 });
      }
    }
  }

  const lines = [...byKey.values()].sort((a, b) => a.day.localeCompare(b.day) || a.product.localeCompare(b.product));
  const total = lines.reduce((s, l) => s + cents(l.subtotal), 0) / 100;
  const products = new Set(lines.filter((l) => l.qty != null).map((l) => l.product));
  const singleProduct = products.size === 1 ? [...products][0] : null;
  const gallons = singleProduct && isGallon(singleProduct)
    ? lines.reduce((s, l) => s + (l.qty ?? 0), 0)
    : null;

  const days = lines.map((l) => l.day);
  const first = days[0] ?? "";
  const last = days[days.length - 1] ?? "";
  const sameMonth = !!first && first.slice(0, 7) === last.slice(0, 7);
  const title = !first
    ? "Fechamento"
    : sameMonth
      ? `Fechamento mensal | ${MONTH_NAMES[Number(first.slice(5, 7)) - 1]} de ${first.slice(0, 4)}`
      : `Período | ${dayBR(first)} a ${dayBR(last)}`;

  const customerName = [...customers.values()][0] ?? "";
  const fileName = [
    "Fechamento",
    slug(customerName) || "Cliente",
    sameMonth ? first.slice(0, 7) : first && last ? `${first}_a_${last}` : "",
  ].filter(Boolean).join("_");

  return { lines, total, singleProduct, gallons, title, fileName, customerName, cancelled, problems: [...new Set(problems)] };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Página A4 pronta para imprimir ou salvar em PDF. */
export function statementHtml(st: Statement, customer: string, title: string): string {
  const showProduct = !st.singleProduct;
  const rows = st.lines.map((l) => `
      <tr>
        <td>${dayBR(l.day)}</td>
        ${showProduct ? `<td>${esc(l.product)}</td>` : ""}
        <td class="r">${l.qty != null ? qtyLabel(l.qty, l.product) : esc(l.product)}</td>
        <td class="r">${l.unitPrice != null ? brl(l.unitPrice) : ""}</td>
        <td class="r">${brl(l.subtotal)}</td>
      </tr>`).join("");
  const totalLabel = st.gallons != null
    ? `Total a pagar | ${st.gallons} ${st.gallons === 1 ? "galão" : "galões"}`
    : "Total a pagar";
  const p = STATEMENT_PAYMENT;

  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<title>${esc(st.fileName)}</title>
<style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Helvetica, Arial, sans-serif; color: #12304a; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  header { background: #102f45; color: #fff; padding: 64px 60px 52px; }
  .brand { font-size: 15px; font-weight: 700; letter-spacing: .02em; margin: 0 0 22px; }
  h1 { font-size: 36px; margin: 0 0 22px; }
  .sub { font-size: 15px; margin: 0; }
  main { padding: 40px 60px; }
  .label { color: #17675f; font-size: 11px; font-weight: 700; text-transform: uppercase; margin: 0 0 8px; }
  h2 { font-size: 22px; margin: 0 0 38px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th { background: #e8f0f0; font-weight: 700; text-align: left; padding: 14px 16px; }
  th:first-child { border-radius: 6px 0 0 6px; } th:last-child { border-radius: 0 6px 6px 0; }
  td { padding: 14px 16px; border-bottom: 1px solid #d5e1e1; }
  .r { text-align: right; }
  .total { display: flex; justify-content: space-between; align-items: center; background: #17675f; color: #fff; border-radius: 8px; padding: 18px 16px; margin: 28px 0 48px; }
  .total span { font-weight: 700; font-size: 15px; }
  .total strong { font-size: 22px; }
  .pix { font-size: 16px; font-weight: 700; margin: 0 0 12px; }
  .pay p { margin: 0 0 8px; font-size: 14px; }
</style></head>
<body>
  <header>
    <p class="brand">DISK ÁGUA ARAÚJO</p>
    <h1>Demonstrativo de cobrança</h1>
    <p class="sub">${esc(title)}</p>
  </header>
  <main>
    <p class="label">Cliente</p>
    <h2>${esc(customer)}</h2>
    <table>
      <thead><tr>
        <th>Entrega</th>${showProduct ? "<th>Produto</th>" : ""}<th class="r">Quantidade</th><th class="r">Valor unitário</th><th class="r">Subtotal</th>
      </tr></thead>
      <tbody>${rows}
      </tbody>
    </table>
    <div class="total"><span>${totalLabel}</span><strong>${brl(st.total)}</strong></div>
    <p class="label">Dados para pagamento</p>
    <div class="pay">
      <p class="pix">${p.pixLabel}&nbsp; ${p.pixKey}</p>
      <p>Titular&nbsp; ${p.holder}</p>
      <p>CNPJ&nbsp; ${p.cnpj}</p>
    </div>
  </main>
</body></html>`;
}

/** Abre a página numa aba nova e chama a impressão (Salvar como PDF). */
export function printStatement(st: Statement, customer: string, title: string): boolean {
  const win = window.open("", "_blank");
  if (!win) return false;
  win.document.write(statementHtml(st, customer, title));
  win.document.close();
  win.focus();
  win.print();
  return true;
}
