/** Primeiro mês que a Brasil NFe pede: a nota de janeiro de 2027 usa a
 *  receita de dezembro de 2025 a novembro de 2026. */
export const PRIMEIRO_MES_SIMPLES = "2025-12";

/** Meses de receita que o contador precisa passar: os 13 últimos meses
 *  fechados (cobrem a nota deste mês e a do próximo), a partir de dez/2025. */
export function simplesMonths(today = new Date()): string[] {
  let y = today.getFullYear();
  let m = today.getMonth(); // mês anterior, de 1 a 12 (0 vira dezembro do ano anterior)
  if (m === 0) { y -= 1; m = 12; }
  const months: string[] = [];
  for (let i = 0; i < 13; i++) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (key < PRIMEIRO_MES_SIMPLES) break;
    months.unshift(key);
    m -= 1;
    if (m === 0) { y -= 1; m = 12; }
  }
  return months;
}

const NOMES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** "2026-11" -> "nov/2026". */
export const monthLabel = (key: string) => `${NOMES[Number(key.slice(5, 7)) - 1]}/${key.slice(0, 4)}`;

/** "13.959,40", "13.959", "13959.40" ou "0" em número; vazio ou inválido vira null. */
export function parseMoney(text: string): number | null {
  const t = text.trim().replace(/^R\$\s*/, "");
  if (!t) return null;
  // Com vírgula é o jeito brasileiro (13.959,40); só com pontos em grupos de
  // três é milhar (13.959); senão o ponto é o decimal (13959.40).
  const normalized = t.includes(",")
    ? t.replace(/\./g, "").replace(",", ".")
    : /^\d{1,3}(\.\d{3})+$/.test(t) ? t.replace(/\./g, "") : t;
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null;
  return Math.round(Number(normalized) * 100) / 100;
}

export const formatMoney = (v: number) => v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
