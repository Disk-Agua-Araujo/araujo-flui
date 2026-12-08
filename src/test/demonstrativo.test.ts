import { describe, it, expect } from "vitest";
import { buildStatement, statementHtml } from "@/lib/billing-statement";
import type { AdminOrderRow } from "@/services/admin-api";

const order = (over: Partial<AdminOrderRow> & { qty?: number; price?: number | null; product?: string } = {}): AdminOrderRow => {
  const { qty = 1, price = 19, product = "Galão Crystal Premier 20L", ...rest } = over;
  return {
    id: Math.random().toString(36).slice(2), channel: "admin", delivery_date: null, delivery_time: null,
    status: "entregue", notes: null, created_at: "2026-10-21T16:51:04Z", fulfillment_type: "delivery",
    payment_method: "pix", payment_method_2: null, payment_amount_1: null, payment_amount_2: null, change_for_2: null,
    is_split_payment: false, total_amount: price == null ? null : qty * price, change_for: null, rider_id: null,
    pix_paid: null, pix_paid_at: null, em_rota_at: null, updated_at: null, updated_by: null, scheduled_date: null,
    scheduled_time: null, reminder_enabled: false, reminder_dismissed: false, payment_due_date: "2026-11-05",
    paid_at: null, paid_by: null,
    customers: { id: "c1", name: "CASA DAS ALIANÇAS GP", phone: null, cnpj: null },
    addresses: null,
    order_items: [{ qty, unit_price: price, products: { name: product } }],
    ...rest,
  };
};

describe("demonstrativo de cobrança", () => {
  it("reproduz o fechamento de outubro da Casa da Aliança", () => {
    const st = buildStatement([
      order({ notes: "PEDIDO ENTREGUE EM 05/10/26", created_at: "2026-10-06T15:00:00Z" }),
      order({ qty: 2, notes: "PEDIDO ENTREGUE EM 13/10/26", created_at: "2026-10-14T15:00:00Z" }),
      order({ qty: 2, created_at: "2026-10-20T15:00:00Z" }),
      order({ status: "cancelado", created_at: "2026-10-08T15:00:00Z" }),
    ]);
    expect(st.problems).toEqual([]);
    expect(st.lines.map((l) => [l.day, l.qty, l.subtotal])).toEqual([
      ["2026-10-05", 1, 19], ["2026-10-13", 2, 38], ["2026-10-20", 2, 38],
    ]);
    expect(st.total).toBe(95);
    expect(st.gallons).toBe(5);
    expect(st.cancelled).toBe(1);
    expect(st.title).toBe("Fechamento mensal | Outubro de 2026");
    expect(st.fileName).toBe("Fechamento_CASA_DAS_ALIANCAS_GP_2026-10");

    const html = statementHtml(st, "Casa da Aliança | Gran Plaza", st.title);
    expect(html).toContain("Total a pagar | 5 galões");
    expect(html).toContain("R$ 95,00");
    expect(html).toContain("2 galões");
    expect(html).not.toContain("<th>Produto</th>");
  });

  it("mais de um produto mostra a coluna Produto e desconto vira linha", () => {
    const st = buildStatement([
      order({ qty: 2, created_at: "2026-10-03T15:00:00Z" }),
      order({ product: "Gelo 5kg", price: 12, created_at: "2026-11-03T15:00:00Z", total_amount: 10 }),
    ]);
    expect(st.singleProduct).toBeNull();
    expect(st.gallons).toBeNull();
    expect(st.total).toBe(48);
    expect(st.lines.find((l) => l.product === "Desconto")?.subtotal).toBe(-2);
    expect(st.title).toBe("Período | 03/10/2026 a 03/11/2026");
    expect(statementHtml(st, "X", st.title)).toContain("<th>Produto</th>");
  });

  it("não gera com item sem preço nem com cliente misturado", () => {
    expect(buildStatement([order({ price: null })]).problems[0]).toMatch(/sem preço/);
    const outro = order({ customers: { id: "c2", name: "Outro", phone: null, cnpj: null } });
    expect(buildStatement([order(), outro]).problems[0]).toMatch(/mais de um cliente/);
  });
});
