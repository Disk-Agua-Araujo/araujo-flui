import type { ArchivedInvoice } from "@/services/admin-api";

/** "aaaa-mm-dd" (ou data e hora ISO) como dd/mm/aaaa, sem passar pelo fuso. */
export const dateBR = (iso: string | null) => {
  if (!iso) return "";
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
};

export const formatDoc = (doc: string | null) => {
  if (!doc) return "";
  if (doc.length === 14) return doc.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
  if (doc.length === 11) return doc.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  return doc;
};

/** Relação das notas que vai junto no pacote, para o contador conferir no Excel. */
export function archiveCsv(notes: ArchivedInvoice[]): string {
  const cell = (v: string) => (/[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [
    ["Número", "Série", "Emissão", "Situação", "Destinatário", "CNPJ/CPF", "Valor", "Chave de acesso"].join(";"),
    ...notes.map((n) => [
      String(n.numero ?? ""),
      String(n.serie ?? ""),
      dateBR(n.emitida_em),
      n.status === "cancelada" ? "Cancelada" : "Autorizada",
      n.destinatario ?? "",
      formatDoc(n.documento),
      (n.valor ?? 0).toFixed(2).replace(".", ","),
      // Chave como texto, senão o Excel mostra em notação científica.
      n.chave ? `="${n.chave}"` : "",
    ].map(cell).join(";")),
  ];
  return "﻿" + lines.join("\r\n") + "\r\n";
}
