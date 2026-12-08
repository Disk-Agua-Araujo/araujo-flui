import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const customer = (i: number) => ({
  id: `cccc${String(i).padStart(4, "0")}-0000-0000-0000-000000000000`,
  name: `Cliente ${i}`,
  phone: `1199999${String(i).padStart(4, "0")}`,
  cnpj: null, email: null, type: "PF" as const,
  created_at: new Date(Date.UTC(2026, 0, 1) + (1000 - i) * 3600_000).toISOString(),
  addresses: [{ id: `a${i}`, street: i === 250 ? "Rua Coronel Oliveira Lima" : "Rua das Flores", number: String(i), neighborhood: "Centro", city: "Santo André", state: "SP", complement: null, zip: null, ibge_code: null, reference: null, is_primary: true }],
});
const all = Array.from({ length: 250 }, (_, i) => customer(i + 1));
const novo = { ...customer(999), name: "Cliente Novo do Pedido", created_at: "2026-12-07T15:00:00Z" };

const listCustomers = vi.fn(async (p?: { ids?: string[]; changedSince?: string }) => {
  if (p?.changedSince) return [novo];
  return all;
});

vi.mock("@/services/admin-api", () => ({
  adminApi: new Proxy({}, {
    get: (_t, name) => {
      if (name === "listCustomers") return listCustomers;
      return async () => ({});
    },
  }),
}));

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

import { CustomersTab } from "@/components/admin/CustomersTab";

const rows = () => screen.getAllByRole("row").length - 1; // tira o cabeçalho

describe("aba Clientes leve", () => {
  it("desenha de 100 em 100, busca na lista toda e, ao voltar, traz só quem mudou", async () => {
    const view = render(<MemoryRouter><CustomersTab active /></MemoryRouter>);
    expect(await screen.findByText("Mostrando 100 de 250")).toBeInTheDocument();
    expect(rows()).toBe(100);

    fireEvent.click(screen.getByRole("button", { name: "Mostrar mais 100" }));
    expect(rows()).toBe(200);

    // A busca acha cliente que não está desenhado.
    fireEvent.change(screen.getByPlaceholderText(/Buscar por nome/), { target: { value: "coronel oliveira" } });
    expect(await screen.findByText("Cliente 250")).toBeInTheDocument();
    expect(rows()).toBe(1);
    fireEvent.change(screen.getByPlaceholderText(/Buscar por nome/), { target: { value: "" } });

    view.rerender(<MemoryRouter><CustomersTab active={false} /></MemoryRouter>);
    view.rerender(<MemoryRouter><CustomersTab active /></MemoryRouter>);
    const table = screen.getByRole("table");
    expect(await within(table).findByText("Cliente Novo do Pedido")).toBeInTheDocument();
    expect(listCustomers).toHaveBeenCalledTimes(2);
    expect(listCustomers.mock.calls[1][0]).toHaveProperty("changedSince");
    // O novo é o mais recente: entra no topo.
    expect(within(screen.getAllByRole("row")[1]).getByText("Cliente Novo do Pedido")).toBeInTheDocument();
  });
});
