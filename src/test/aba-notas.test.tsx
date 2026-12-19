import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const listArchivedInvoices = vi.fn();
const getArchiveFiles = vi.fn();
const getInvoiceFile = vi.fn();

vi.mock("@/services/admin-api", () => ({
  adminApi: {
    listArchivedInvoices: (...a: unknown[]) => listArchivedInvoices(...a),
    getArchiveFiles: (...a: unknown[]) => getArchiveFiles(...a),
    getInvoiceFile: (...a: unknown[]) => getInvoiceFile(...a),
  },
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import { InvoicesTab } from "@/components/admin/InvoicesTab";

const base = {
  serie: 2, cancelada_em: null, documento: "12345678000190", tem_xml: true, eventos_pendentes: false,
  ibs_cbs: true, simples_ibs_cbs: false, falta_simples_ibs_cbs: false,
};
const notes = [
  { ...base, id: "a", status: "autorizada", numero: 145, chave: "35A", emitida_em: "2026-12-16", destinatario: "IBRASIL LTDA", valor: 434 },
  { ...base, id: "b", status: "cancelada", numero: 146, chave: "35B", emitida_em: "2026-12-18", destinatario: "PADARIA LTDA", valor: 72, eventos_pendentes: true },
];

describe("Aba Notas", () => {
  beforeEach(() => {
    listArchivedInvoices.mockReset();
    getArchiveFiles.mockReset();
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
  });

  it("lista as notas do ano com o resumo e baixa o pacote", async () => {
    listArchivedInvoices.mockResolvedValue(notes);
    getArchiveFiles.mockResolvedValue({ files: [{ path: "autorizadas/NFe35A.xml", content: "<a/>" }], missing: [] });
    render(<InvoicesTab />);

    expect(await screen.findByText("IBRASIL LTDA")).toBeInTheDocument();
    expect(screen.getByText(/1 autorizada \(R\$\s*434,00\) · 1 cancelada/)).toBeInTheDocument();
    // Período padrão: este ano.
    const [from, to] = listArchivedInvoices.mock.calls[0];
    expect(from).toMatch(/^\d{4}-01-01$/);
    expect(to).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    fireEvent.click(screen.getByRole("button", { name: /Baixar XMLs/ }));
    await waitFor(() => expect(getArchiveFiles).toHaveBeenCalledWith(["a", "b"]));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    // Nota cancelada sem o XML do cancelamento: recarrega depois de buscar.
    await waitFor(() => expect(listArchivedInvoices).toHaveBeenCalledTimes(2));
  });

  it("avisa quando nota de março de 2027 em diante sai sem a alíquota do Simples", async () => {
    listArchivedInvoices.mockResolvedValue([{ ...notes[0], emitida_em: "2027-03-02", falta_simples_ibs_cbs: true }]);
    render(<InvoicesTab />);
    expect(await screen.findByText(/sem a alíquota de IBS e CBS do Simples Nacional/)).toBeInTheDocument();
  });

  it("período sem nota", async () => {
    listArchivedInvoices.mockResolvedValue([]);
    render(<InvoicesTab />);
    expect(await screen.findByText("Nenhuma nota emitida neste período.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Baixar XMLs/ })).toBeDisabled();
  });
});
