import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const base = {
  channel: "ligacao", delivery_date: null, delivery_time: null, status: "entregue", notes: null,
  fulfillment_type: "delivery", payment_method: "pix", payment_method_2: null, payment_amount_1: null,
  payment_amount_2: null, change_for_2: null, is_split_payment: false, total_amount: 13, change_for: null,
  rider_id: null, pix_paid: false, pix_paid_at: null, em_rota_at: null, updated_at: null, updated_by: null,
  scheduled_date: null, scheduled_time: null, reminder_enabled: false, reminder_dismissed: false,
  payment_due_date: null, paid_at: null, paid_by: null, customers: null,
  addresses: { street: "Rua das Flores", number: "10", neighborhood: "Centro", city: "Santo André", complement: null },
  order_items: [{ qty: 1, product_id: "p1", unit_price: 13, products: { name: "Galão 20L" } }],
  invoices: [],
};
const recente = { ...base, id: "bbbb0001-0000-0000-0000-000000000000", created_at: "2026-12-06T15:00:00Z" };
const antigo = { ...base, id: "bbbb0002-0000-0000-0000-000000000000", created_at: "2026-09-01T15:00:00Z" };
const novo = { ...base, id: "bbbb0003-0000-0000-0000-000000000000", created_at: "2026-12-07T14:00:00Z" };

let serverRecent = [recente];
const listOrders = vi.fn(async (p: { page?: number; since?: string }) => {
  // Volta à aba: só os últimos 7 dias.
  if (p.since === "2026-11-30") return { rows: serverRecent, total: serverRecent.length, page: 0, pageSize: 1000 };
  // Abertura: 1500 pedidos em duas páginas.
  return p.page ? { rows: [antigo], total: 1500, page: 1, pageSize: 1000 } : { rows: [recente], total: 1500, page: 0, pageSize: 1000 };
});

vi.mock("@/services/admin-api", () => ({
  adminApi: new Proxy({}, {
    get: (_t, name) => {
      if (name === "listOrders") return listOrders;
      if (name === "listRiders") return async () => [];
      return async () => ({});
    },
  }),
}));

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

import { OrdersTab } from "@/components/admin/OrdersTab";

describe("aba Pedidos leve", () => {
  beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-07T15:00:00")); });
  afterAll(() => { vi.useRealTimers(); });

  it("abre com os 4 meses em páginas de 1000 e, ao voltar à aba, busca só a última semana", async () => {
    const view = render(<MemoryRouter><OrdersTab active /></MemoryRouter>);
    expect(await screen.findByText("2 pedidos encontrados", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(listOrders.mock.calls[0][0]).toMatchObject({ page: 0, pageSize: 1000, since: "2026-08-07" });
    expect(listOrders).toHaveBeenCalledTimes(2);

    serverRecent = [novo, recente];
    view.rerender(<MemoryRouter><OrdersTab active={false} /></MemoryRouter>);
    view.rerender(<MemoryRouter><OrdersTab active /></MemoryRouter>);
    expect(await screen.findByText("3 pedidos encontrados", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(listOrders).toHaveBeenCalledTimes(3);
    expect(listOrders).toHaveBeenLastCalledWith(expect.objectContaining({ since: "2026-11-30" }));
  });
});
