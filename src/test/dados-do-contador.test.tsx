import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { monthLabel, parseMoney, simplesMonths } from "@/lib/simples-months";

const getFiscalSettings = vi.fn();
const saveFiscalSettings = vi.fn();

vi.mock("@/services/admin-api", () => ({
  adminApi: {
    getFiscalSettings: (...a: unknown[]) => getFiscalSettings(...a),
    saveFiscalSettings: (...a: unknown[]) => saveFiscalSettings(...a),
  },
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import { AccountantDataForm } from "@/components/admin/AccountantDataForm";

describe("Meses de receita do Simples", () => {
  it("em dezembro de 2026 pede de dez/2025 a nov/2026", () => {
    const m = simplesMonths(new Date(2026, 11, 18));
    expect(m[0]).toBe("2025-12");
    expect(m[m.length - 1]).toBe("2026-11");
    expect(m).toHaveLength(12);
  });

  it("em janeiro de 2027 entra dezembro e no máximo 13 meses", () => {
    expect(simplesMonths(new Date(2027, 0, 5)).slice(-1)[0]).toBe("2026-12");
    const marco = simplesMonths(new Date(2027, 2, 10));
    expect(marco).toHaveLength(13);
    expect(marco[0]).toBe("2026-02");
    expect(marco[12]).toBe("2027-02");
  });

  it("entende valor do jeito brasileiro", () => {
    expect(parseMoney("13.959,40")).toBe(13959.4);
    expect(parseMoney("R$ 13.959")).toBe(13959);
    expect(parseMoney("13959.40")).toBe(13959.4);
    expect(parseMoney("0")).toBe(0);
    expect(parseMoney("")).toBeNull();
    expect(parseMoney("treze mil")).toBeNull();
    expect(monthLabel("2026-11")).toBe("nov/2026");
  });
});

describe("Dados do contador", () => {
  beforeEach(() => {
    getFiscalSettings.mockReset();
    saveFiscalSettings.mockReset();
  });

  it("mostra o que falta e salva a receita digitada", async () => {
    getFiscalSettings.mockResolvedValue({
      simples_anexo: "I", inicio_atividade: null, receitas: { "2025-01": 10 }, updated_by: null, updated_at: null,
    });
    saveFiscalSettings.mockImplementation(async (p) => ({ ...p, updated_by: "MLucindodisk", updated_at: "2026-12-18T22:00:00Z" }));
    render(<AccountantDataForm />);

    expect(await screen.findByText(/Falta a receita de \d+ meses/)).toBeInTheDocument();
    const months = simplesMonths();
    fireEvent.change(screen.getByLabelText(monthLabel(months[0])), { target: { value: "13.959,40" } });
    fireEvent.click(screen.getByRole("button", { name: /Salvar/ }));

    await waitFor(() => expect(saveFiscalSettings).toHaveBeenCalled());
    const payload = saveFiscalSettings.mock.calls[0][0];
    expect(payload.simples_anexo).toBe("I");
    expect(payload.receitas[months[0]]).toBe(13959.4);
    // Mês antigo, fora da tela, continua guardado.
    expect(payload.receitas["2025-01"]).toBe(10);
    expect(await screen.findByText(/Salvo por MLucindodisk/)).toBeInTheDocument();
  });

  it("não salva valor que não entende", async () => {
    getFiscalSettings.mockResolvedValue({ simples_anexo: null, inicio_atividade: null, receitas: {}, updated_by: null, updated_at: null });
    render(<AccountantDataForm />);
    expect(await screen.findByText(/Falta o anexo/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(monthLabel(simplesMonths()[0])), { target: { value: "treze mil" } });
    fireEvent.click(screen.getByRole("button", { name: /Salvar/ }));
    await new Promise((r) => setTimeout(r, 50));
    expect(saveFiscalSettings).not.toHaveBeenCalled();
  });
});
