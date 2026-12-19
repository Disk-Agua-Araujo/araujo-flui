// Monta a NF-e (modelo 55) da Brasil NFe a partir de um pedido do Disk.
// TypeScript puro, sem import: a edge function usa e os testes do vitest também.

export type NfeItem = {
  productId: string;
  name: string;
  qty: number;
  unitPrice: number | null;
  ncm: string | null;
  cest: string | null;
  cfop: string | null;
  cstCsosn: string | null;
  /** CST de PIS e de COFINS (o mesmo para os dois). Alíquota vai zerada:
   *  regime com alíquota de PIS/COFINS deve usar o grupo tributário. */
  pisCofinsCst?: string | null;
  origem: number;
  unidade: string;
  taxGroup: string | null;
};

export type NfeInput = {
  orderId: string;
  /** Ids do cadastro, para o "Completar agora" saber o que atualizar. */
  customerId?: string | null;
  addressId?: string | null;
  /** Número do pedido de compra do cliente (loja de rede costuma exigir na nota). */
  purchaseOrder?: string | null;
  /** Observações digitadas no bloco da nota; saem nas informações complementares. */
  notes?: string | null;
  channel: string;
  fulfillmentType: string;
  totalAmount: number | null;
  payment: {
    method: string | null;
    method2: string | null;
    amount1: number | null;
    amount2: number | null;
    isSplit: boolean;
    dueDate: string | null;
    paidAt: string | null;
  };
  customer: {
    name: string;
    /** Razão social; quando vazia, a nota usa o nome do cadastro. */
    legalName?: string | null;
    type: "PF" | "PJ";
    cpf: string | null;
    cnpj: string | null;
    ie: string | null;
    ieIndicator: number | null;
    email: string | null;
    phone: string | null;
  } | null;
  address: {
    street: string;
    number: string;
    neighborhood: string;
    city: string;
    state: string;
    zip: string | null;
    complement: string | null;
    ibge: string | null;
  } | null;
  items: NfeItem[];
  /** Nota agrupada: uma linha por pedido (data da entrega, itens e valor),
   *  que sai nas informações complementares. */
  orderLines?: string[];
  /** Nota agrupada: pagamento já somado por forma (substitui payment). */
  payments?: { method: string | null; value: number; aPrazo: boolean }[];
};

/** Pedido que entra numa nota agrupada. */
export type NfeGroupOrder = {
  id: string;
  /** Dia da entrega, AAAA-MM-DD (ver deliveryDay). */
  date: string;
  fulfillmentType: string;
  totalAmount: number | null;
  payment: NfeInput["payment"];
  items: NfeItem[];
};

const digits = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "");

// Pedido sem bairro grava "—" no endereço, e a SEFAZ recusa o traço (xBairro).
export const hasNeighborhood = (v: string | null | undefined) => /[\p{L}\d]/u.test(v ?? "");

// Frase obrigatória na nota de empresa do Simples Nacional, no texto que o
// contador do Disk já usa (NF-e 93, de 08/09/2026).
export const SIMPLES_OBS = "DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE ICMS, ISS E IPI.";

// Estes estados não aceitam destinatário "contribuinte isento" (indIEDest 2,
// rejeição 805). Neles, empresa isenta de IE vai como não contribuinte (9).
const UF_SEM_ISENTO = new Set(["AM", "BA", "CE", "GO", "MG", "MS", "MT", "PE", "RN", "SE", "SP"]);

// Em homologação a SEFAZ recusa (rejeição 598) destinatário com outro nome.
export const HOMOLOGACAO_NOME = "NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL";
const cents = (n: number) => Math.round(n * 100);
/** 3705 -> "37,05"; 123400 -> "1.234,00". */
const brl = (c: number) => {
  const [int, dec] = (c / 100).toFixed(2).split(".");
  return `R$ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${dec}`;
};

/** Dia em que o pedido foi entregue, AAAA-MM-DD. O Disk costuma lançar o
 *  pedido dias depois e escrever "ENTREGUE EM 05/10/26" na observação, então
 *  vale nessa ordem: data de entrega do pedido, data escrita na observação,
 *  dia em que o pedido foi criado (horário de São Paulo). */
export function deliveryDay(o: { delivery_date?: string | null; notes?: string | null; created_at: string }): string {
  if (o.delivery_date) return o.delivery_date.slice(0, 10);
  const created = new Date(new Date(o.created_at).getTime() - 3 * 3600_000).toISOString().slice(0, 10);
  const m = (o.notes ?? "").match(/entregue\s*(?:em\s*|dia\s*)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?!\d)/i);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : Number(created.slice(0, 4));
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  return created;
}

// Forma de pagamento da NF-e (tPag). Pix do Disk é chave fixa (estático, 20);
// cartão sem saber se é crédito ou débito vai como 99 com descrição; venda a
// prazo vai como crediário (05). Ajustar aqui se o contador pedir outro código.
const PAYMENT_CODES: Record<string, { code: string; label?: string }> = {
  cash: { code: "01" },
  pix: { code: "20" },
  card: { code: "99", label: "Cartão" },
};

/** CFOP do produto que não serve para venda dentro de SP, ou null se serve.
 *  1xxx, 2xxx e 3xxx são de entrada (compra): misturar com a venda dá a
 *  recusa "combinação de CFOPs de entrada e saída". */
export function cfopProblem(cfop: string | null | undefined): string | null {
  const c = digits(cfop);
  if (c.length !== 4) return null;
  if (/^[123]/.test(c)) return `o CFOP ${c} é de entrada (compra). Na venda use o de saída, normalmente 5102.`;
  if (!c.startsWith("5")) return `o CFOP ${c} não é de venda dentro de SP. Use o de saída, normalmente 5102.`;
  return null;
}

// O Disk é do Simples Nacional (CRT 1): o ICMS do item vai por CSOSN.
const CSOSN = new Set(["101", "102", "103", "201", "202", "203", "300", "400", "500", "900"]);

/** Combinação de CFOP, CSOSN, PIS/COFINS e CEST que não fecha, ou null.
 *  Desde 01/07/2026 a água mineral saiu da substituição tributária em SP
 *  (Portaria SRE 9/2026): revenda sem ST é CFOP 5102 com CSOSN 102. Com ST
 *  (refrigerante, por exemplo) é CFOP 5405 com CSOSN 500. Misturar os dois
 *  foi o que aconteceu com o Galão Crystal Premier 20L em 117 notas. */
export function taxProblem(it: { cfop: string | null; cstCsosn: string | null; pisCofinsCst?: string | null; cest: string | null }): string | null {
  const cfop = digits(it.cfop);
  const cs = digits(it.cstCsosn);
  const pis = digits(it.pisCofinsCst);
  const cest = digits(it.cest);
  if (cs && !CSOSN.has(cs)) return `o CSOSN ${cs} não existe. Empresa do Simples Nacional usa CSOSN, normalmente 102.`;
  if (cfop === "5405" && cs && cs !== "500") {
    return `o CFOP 5405 (mercadoria com ICMS já retido por substituição tributária) pede o CSOSN 500, e está ${cs}. Sem substituição tributária, use CFOP 5102 com CSOSN 102.`;
  }
  if (cs === "500" && cfop && cfop !== "5405") return `o CSOSN 500 (ICMS já retido por substituição tributária) pede o CFOP 5405, e está ${cfop}.`;
  if (pis && Number(pis) >= 50 && Number(pis) <= 98) return `o CST de PIS/COFINS ${pis} é de entrada (compra). Na venda use o de saída, normalmente 49.`;
  if (cest && cest.length !== 7) return `o CEST ${it.cest} tem que ter 7 dígitos.`;
  return null;
}

/** Frete cobrado como produto ("frete", "taxa de entrega"): na nota ele vai
 *  no campo de frete, não como mercadoria, e não precisa de NCM. */
export const isFreightItem = (name: string) => /^\s*(frete|taxa\s+de\s+entrega|entrega)\s*$/i.test(name.replace(/\s*\(pedido [^)]*\)$/, ""));

/** Ajustes de cadastro que impedem a emissão, em português de balcão. */
export function checkNfe(input: NfeInput): string[] {
  const problems: string[] = [];
  const c = input.customer;
  if (!c) {
    problems.push("O pedido não tem cliente cadastrado. Vincule um cliente ao pedido.");
  } else if (c.type === "PF" && digits(c.cpf).length !== 11) {
    problems.push(`Falta o CPF de ${c.name}. Preencha no cadastro do cliente.`);
  } else if (c.type === "PJ") {
    if (digits(c.cnpj).length !== 14) problems.push(`Falta o CNPJ de ${c.name}.`);
    if (c.ieIndicator === 1 && !digits(c.ie)) problems.push(`${c.name} é contribuinte de ICMS e está sem inscrição estadual.`);
    if (c.ieIndicator == null && !digits(c.ie)) problems.push(`Falta a situação no ICMS de ${c.name} (contribuinte, isento ou não contribuinte).`);
  }

  const a = input.address;
  if (!a) {
    problems.push("O pedido não tem endereço, nem o cliente tem um endereço cadastrado.");
  } else {
    if (digits(a.zip).length !== 8) problems.push("Falta o CEP do endereço.");
    else if (digits(a.ibge).length !== 7) problems.push("Não foi possível achar o município pelo CEP. Confira o CEP do endereço.");
    if (!a.street || !a.number) problems.push("Endereço sem rua ou sem número.");
    if (!hasNeighborhood(a.neighborhood)) problems.push("Falta o bairro do endereço.");
    // A tributação cadastrada é de venda dentro de SP (CFOP 5xxx). Venda para
    // outro estado muda CFOP (6xxx) e pode ter DIFAL: não sai sem o contador.
    const uf = (a.state || "SP").trim().toUpperCase();
    if (uf !== "SP") {
      problems.push(`Entrega em outro estado (${uf}): a nota interestadual tem outra tributação. Fale com o contador antes de emitir.`);
    }
  }

  const goods = input.items.filter((it) => !isFreightItem(it.name));
  if (input.items.length === 0) problems.push("O pedido não tem itens.");
  else if (goods.length === 0) problems.push("O pedido só tem frete. A nota precisa de pelo menos uma mercadoria.");
  for (const it of input.items) {
    if (it.unitPrice === null) problems.push(`${it.name}: sem preço no pedido.`);
  }
  for (const it of goods) {
    if (digits(it.ncm).length !== 8) problems.push(`${it.name}: falta o NCM no cadastro do produto.`);
    if (!it.taxGroup && (digits(it.cfop).length !== 4 || !digits(it.cstCsosn))) {
      problems.push(`${it.name}: falta a tributação (grupo tributário, ou CFOP e CST) no cadastro do produto.`);
    } else if (!it.taxGroup && cfopProblem(it.cfop)) {
      problems.push(`${it.name}: ${cfopProblem(it.cfop)}`);
    } else if (!it.taxGroup && !digits(it.pisCofinsCst)) {
      problems.push(`${it.name}: falta o CST de PIS/COFINS no cadastro do produto.`);
    } else if (!it.taxGroup && taxProblem(it)) {
      problems.push(`${it.name}: ${taxProblem(it)}`);
    } else if (it.taxGroup && digits(it.cest) && taxProblem({ cfop: null, cstCsosn: null, cest: it.cest })) {
      problems.push(`${it.name}: ${taxProblem({ cfop: null, cstCsosn: null, cest: it.cest })}`);
    }
  }

  const sum = input.items.reduce((s, it) => s + cents((it.unitPrice ?? 0) * it.qty), 0);
  const total = input.totalAmount != null ? cents(input.totalAmount) : sum;
  if (total <= 0) problems.push("O pedido está sem valor.");

  return [...new Set(problems)];
}

export type NfeFixes = {
  /** Itens do pedido sem preço (produto "Consulte no WhatsApp"). */
  prices: { productId: string; name: string; qty: number }[];
  products: {
    id: string; name: string; ncm: string | null; cest: string | null; cfop: string | null;
    cstCsosn: string | null; pisCofinsCst: string | null; origem: number; taxGroup: string | null;
  }[];
  customer: {
    id: string; name: string; type: "PF" | "PJ"; cpf: string | null; cnpj: string | null;
    ie: string | null; ieIndicator: number | null; needs: ("cpf" | "cnpj" | "ie")[];
  } | null;
  /** needs diz o que falta: CEP (ou município que não saiu do CEP) e/ou bairro. */
  address: { id: string; label: string; zip: string | null; needs: ("zip" | "neighborhood")[] } | null;
};

/** O que dá para completar no próprio bloco da nota: preço do item, dados
 *  fiscais do produto, documento e IE do cliente e CEP e bairro do endereço. */
export function nfeFixes(input: NfeInput): NfeFixes {
  const prices = input.items
    .filter((it) => it.unitPrice === null)
    .map((it) => ({ productId: it.productId, name: it.name, qty: it.qty }));
  const seen = new Set<string>();
  const products = input.items
    .filter((it) => {
      if (isFreightItem(it.name)) return false;
      const missing = digits(it.ncm).length !== 8
        || (!it.taxGroup && (digits(it.cfop).length !== 4 || !!cfopProblem(it.cfop) || !digits(it.cstCsosn) || !digits(it.pisCofinsCst) || !!taxProblem(it)));
      if (!missing || seen.has(it.productId)) return false;
      seen.add(it.productId);
      return true;
    })
    .map((it) => ({
      id: it.productId, name: it.name, ncm: it.ncm, cest: it.cest, cfop: it.cfop,
      cstCsosn: it.cstCsosn, pisCofinsCst: it.pisCofinsCst ?? null, origem: it.origem ?? 0, taxGroup: it.taxGroup,
    }));

  let customer: NfeFixes["customer"] = null;
  const c = input.customer;
  if (c && input.customerId) {
    const needs: ("cpf" | "cnpj" | "ie")[] = [];
    if (c.type === "PF" && digits(c.cpf).length !== 11) needs.push("cpf");
    if (c.type === "PJ" && digits(c.cnpj).length !== 14) needs.push("cnpj");
    if (c.type === "PJ" && !digits(c.ie) && c.ieIndicator !== 2 && c.ieIndicator !== 9) needs.push("ie");
    if (needs.length) {
      customer = { id: input.customerId, name: c.name, type: c.type, cpf: c.cpf, cnpj: c.cnpj, ie: c.ie, ieIndicator: c.ieIndicator, needs };
    }
  }

  const a = input.address;
  const addressNeeds: ("zip" | "neighborhood")[] = [];
  if (a && (digits(a.zip).length !== 8 || digits(a.ibge).length !== 7)) addressNeeds.push("zip");
  if (a && !hasNeighborhood(a.neighborhood)) addressNeeds.push("neighborhood");
  const address = a && input.addressId && addressNeeds.length
    ? { id: input.addressId, label: `${a.street}, ${a.number}`, zip: a.zip, needs: addressNeeds }
    : null;

  return { prices, products, customer, address };
}

/** Junta os pedidos de uma nota agrupada. Item do mesmo produto pelo mesmo
 *  preço soma a quantidade; preço diferente vira outra linha. O total é a
 *  soma dos totais dos pedidos (com os descontos de cada um) e o pagamento
 *  soma por forma: a prazo em aberto conta como crediário. */
export function mergeGroupOrders(
  orders: NfeGroupOrder[],
): Pick<NfeInput, "items" | "totalAmount" | "payments" | "orderLines" | "fulfillmentType"> {
  const items: NfeItem[] = [];
  const sameLine = new Map<string, NfeItem>();
  const byMethod = new Map<string, { method: string | null; cents: number; aPrazo: boolean }>();
  const pay = (method: string | null, aPrazo: boolean, value: number) => {
    const key = aPrazo ? "a-prazo" : method ?? "sem-forma";
    const p = byMethod.get(key) ?? { method: aPrazo ? null : method, cents: 0, aPrazo };
    p.cents += value;
    byMethod.set(key, p);
  };
  let total = 0;
  const orderLines: string[] = [];

  for (const o of [...orders].sort((a, b) => a.date.localeCompare(b.date))) {
    const code = o.id.slice(0, 8).toUpperCase();
    for (const it of o.items) {
      // Item sem preço não soma com nada: a conferência aponta o pedido dele.
      if (it.unitPrice === null) {
        items.push({ ...it, name: `${it.name} (pedido ${code})` });
        continue;
      }
      const key = `${it.productId}|${cents(it.unitPrice)}`;
      const line = sameLine.get(key);
      if (line) {
        line.qty += it.qty;
      } else {
        const copy = { ...it };
        sameLine.set(key, copy);
        items.push(copy);
      }
    }

    const sum = o.items.reduce((s, it) => s + cents((it.unitPrice ?? 0) * it.qty), 0);
    const orderTotal = o.totalAmount != null ? cents(o.totalAmount) : sum;
    total += orderTotal;
    // Como o Disk já escreve no fechamento: "05/10/26 - 2 Galão R$ 19,00 cada = R$ 38,00".
    const [y, mo, d] = o.date.split("-");
    const what = o.items.map((it) => {
      if (it.unitPrice === null) return `${it.qty} ${it.name}`;
      return `${it.qty} ${it.name} ${brl(cents(it.unitPrice))}${it.qty > 1 ? " cada" : ""}`;
    }).join(", ");
    orderLines.push(`${d}/${mo}/${y.slice(2)} - ${what} = ${brl(orderTotal)}`);

    const p = o.payment;
    const aPrazo = !!p.dueDate && !p.paidAt;
    if (!aPrazo && p.isSplit && p.amount1 && p.amount2 && cents(p.amount1 + p.amount2) === orderTotal) {
      pay(p.method, false, cents(p.amount1));
      pay(p.method2, false, cents(p.amount2));
    } else {
      pay(p.method, aPrazo, orderTotal);
    }
  }

  return {
    items,
    totalAmount: total / 100,
    payments: [...byMethod.values()]
      .filter((p) => p.cents > 0)
      .map((p) => ({ method: p.method, value: p.cents / 100, aPrazo: p.aPrazo })),
    orderLines,
    fulfillmentType: orders.length > 0 && orders.every((o) => o.fulfillmentType === "pickup") ? "pickup" : "delivery",
  };
}

/** Entregas da nota agrupada nas informações complementares. A SEFAZ aceita
 *  até 5.000 caracteres no campo: passando de 3.500, as últimas entregas
 *  viram um resumo para sobrar espaço para o resto da observação. */
function groupObservation(lines: string[], totalCents: number): string {
  const head = `Entregas (${lines.length}): `;
  const tail = ` / Total ${brl(totalCents)}`;
  const kept: string[] = [];
  let size = head.length + tail.length;
  for (const [i, line] of lines.entries()) {
    const rest = lines.length - i;
    const more = ` / e mais ${rest} entrega${rest > 1 ? "s" : ""}`;
    if (size + line.length + 3 + (rest > 1 ? more.length : 0) > 3500) {
      kept.push(more.slice(3));
      break;
    }
    kept.push(line);
    size += line.length + 3;
  }
  return head + kept.join(" / ") + tail;
}

/** Payload de /Fiscal/EnviarNotaFiscal. Chame checkNfe antes. */
export function buildNfePayload(input: NfeInput, ambiente: 1 | 2): Record<string, unknown> {
  const c = input.customer!;
  const a = input.address!;
  // Frete cobrado como produto sai no campo de frete do último item.
  const freight = input.items
    .filter((it) => isFreightItem(it.name))
    .reduce((s, it) => s + cents((it.unitPrice ?? 0) * it.qty), 0);
  const goods = input.items.filter((it) => !isFreightItem(it.name));
  const gross = goods.map((it) => cents((it.unitPrice ?? 0) * it.qty));
  const sum = gross.reduce((s, g) => s + g, 0) + freight;
  const total = input.totalAmount != null ? cents(input.totalAmount) : sum;

  // Total menor que a soma vira desconto rateado pelos itens; maior vira
  // "outras despesas" no último item. A soma da nota bate com o pedido.
  const discounts = gross.map(() => 0);
  let extra = 0;
  const goodsSum = sum - freight;
  if (total < sum) {
    // O desconto sai das mercadorias; o frete vai inteiro.
    const diff = Math.min(sum - total, goodsSum);
    let given = 0;
    gross.forEach((g, i) => {
      discounts[i] = Math.floor((diff * g) / goodsSum);
      given += discounts[i];
    });
    for (let i = gross.length - 1; given < diff && i >= 0; i--) {
      const room = gross[i] - discounts[i];
      const take = Math.min(room, diff - given);
      discounts[i] += take;
      given += take;
    }
  } else if (total > sum) {
    extra = total - sum;
  }

  const isPJ = c.type === "PJ";
  const rawIndicator = isPJ ? (c.ieIndicator ?? (digits(c.ie) ? 1 : 9)) : 9;
  const ieIndicator = rawIndicator === 2 && UF_SEM_ISENTO.has((a.state || "SP").toUpperCase()) ? 9 : rawIndicator;
  const consumidorFinal = !(isPJ && ieIndicator === 1);
  const pickup = input.fulfillmentType === "pickup";

  const presenca = pickup ? 1
    : input.channel === "site" ? 2
    : input.channel === "ligacao" || input.channel === "whatsapp" ? 3
    : 9;

  const produtos = goods.map((it, i) => {
    const produto: Record<string, unknown> = {
      CodProdutoServico: it.productId.slice(0, 8).toUpperCase(),
      NmProduto: it.name,
      NCM: digits(it.ncm),
      Quantidade: it.qty,
      UnidadeComercial: it.unidade || "UN",
      ValorUnitario: it.unitPrice ?? 0,
      ValorTotal: gross[i] / 100,
      OrigemProduto: it.origem ?? 0,
    };
    if (digits(it.cest)) produto.CEST = digits(it.cest);
    if (discounts[i]) produto.ValorDesconto = discounts[i] / 100;
    if (extra && i === goods.length - 1) produto.ValorOutrasDespesas = extra / 100;
    if (freight && i === goods.length - 1) produto.ValorFrete = freight / 100;
    if (it.taxGroup) {
      produto.CodTributacao = it.taxGroup;
    } else {
      produto.CFOP = Number(digits(it.cfop));
      const pisCofins = { CodSituacaoTributaria: digits(it.pisCofinsCst).padStart(2, "0"), Aliquota: 0 };
      produto.Imposto = {
        ICMS: { CodSituacaoTributaria: digits(it.cstCsosn) },
        PIS: pisCofins,
        COFINS: { ...pisCofins },
      };
    }
    return produto;
  });

  const p = input.payment;
  const aPrazo = !!p.dueDate && !p.paidAt;
  const pagamento = (method: string | null, value: number, prazo = aPrazo) => {
    if (prazo) return { IndicadorPagamento: 1, FormaPagamento: "05", VlPago: value / 100 };
    const m = method ? PAYMENT_CODES[method] : undefined;
    const code = m?.code ?? "99";
    return {
      IndicadorPagamento: 0,
      FormaPagamento: code,
      VlPago: value / 100,
      ...(code === "99" ? { Descricao: m?.label ?? "Não informado" } : {}),
    };
  };
  const split = p.isSplit && p.amount1 && p.amount2 && cents(p.amount1 + p.amount2) === total;
  let pagamentos = split
    ? [pagamento(p.method, cents(p.amount1!)), pagamento(p.method2, cents(p.amount2!))]
    : [pagamento(p.method, total)];
  // Nota agrupada: uma linha por forma. A última absorve o arredondamento
  // para a soma bater com o total da nota.
  if (input.payments?.length) {
    const values = input.payments.map((g) => cents(g.value));
    values[values.length - 1] += total - values.reduce((s, v) => s + v, 0);
    pagamentos = input.payments.map((g, i) => pagamento(g.method, values[i], g.aPrazo));
  }

  return {
    TipoAmbiente: ambiente,
    ModeloDocumento: 55,
    Finalidade: 1,
    NaturezaOperacao: "VENDA DE MERCADORIA",
    IndicadorPresenca: presenca,
    ConsumidorFinal: consumidorFinal,
    CalcularIBPT: consumidorFinal,
    IdentificadorInterno: input.orderId,
    EnviarEmail: !!c.email,
    Observacao: [
      input.orderLines?.length
        ? groupObservation(input.orderLines, total)
        : `Pedido ${input.orderId.slice(0, 8).toUpperCase()}`,
      input.purchaseOrder?.trim() ? `Nº Pedido de compras: ${input.purchaseOrder.trim().slice(0, 60)}` : null,
      // Quebra de linha vira " / ": caractere de controle pode ser recusado pela SEFAZ.
      input.notes?.trim()
        ? input.notes.trim().split(/\s*\r?\n\s*/).filter(Boolean).join(" / ").replace(/\s+/g, " ").slice(0, 1000)
        : null,
      SIMPLES_OBS,
    ].filter(Boolean).join(" - "),
    Cliente: {
      CpfCnpj: isPJ ? digits(c.cnpj) : digits(c.cpf),
      NmCliente: ambiente === 2 ? HOMOLOGACAO_NOME : (c.legalName?.trim() || c.name),
      IndicadorIe: ieIndicator,
      ...(ieIndicator === 1 ? { Ie: digits(c.ie) } : {}),
      Endereco: {
        Cep: digits(a.zip),
        Logradouro: a.street,
        Numero: a.number,
        ...(a.complement ? { Complemento: a.complement } : {}),
        Bairro: a.neighborhood || "Centro",
        CodMunicipio: digits(a.ibge),
        Municipio: a.city,
        Uf: a.state || "SP",
        CodPais: 1058,
        Pais: "Brasil",
      },
      Contato: {
        ...(digits(c.phone) ? { Telefone: digits(c.phone) } : {}),
        ...(c.email ? { Email: c.email } : {}),
      },
    },
    Produtos: produtos,
    Pagamentos: pagamentos,
    // Entrega com os motoboys do Disk é transporte próprio do remetente (3);
    // retirada na loja não tem transporte (9).
    Transporte: { ModalidadeFrete: pickup ? 9 : 3 },
  };
}

type BrasilNfeErrors = {
  Error?: string;
  Avisos?: string[];
  erros?: { codigo?: string; descricao?: string; correcao?: string }[];
  ReturnNF?: { CodStatusRespostaSefaz?: number; DsStatusRespostaSefaz?: string };
};

/** Junta os motivos de recusa num texto só para mostrar no painel. */
export function describeNfeError(resp: BrasilNfeErrors): string {
  const parts: string[] = [];
  const r = resp.ReturnNF;
  if (r?.DsStatusRespostaSefaz) parts.push(r.CodStatusRespostaSefaz ? `${r.CodStatusRespostaSefaz}: ${r.DsStatusRespostaSefaz}` : r.DsStatusRespostaSefaz);
  if (resp.Error) parts.push(resp.Error);
  for (const e of resp.erros ?? []) {
    parts.push([e.descricao, e.correcao].filter(Boolean).join(" "));
  }
  // 539/204: o número já foi usado (por outro emissor ou por esta mesma
  // empresa). Nada foi emitido; o que resolve é a numeração na Brasil NFe.
  if (r?.CodStatusRespostaSefaz === 539 || r?.CodStatusRespostaSefaz === 204) {
    parts.push("Esse número de nota já foi usado. Ajuste a série ou o próximo número no painel da Brasil NFe e emita de novo.");
  }
  // 234: a IE do cadastro é de outra empresa. Reenviar a mesma nota só leva ao 656.
  if (r?.CodStatusRespostaSefaz === 234) {
    parts.push("A inscrição estadual do cadastro não é deste CNPJ. Confira a IE no Cadesp ou no Sintegra e corrija no cadastro do cliente antes de emitir de novo.");
  }
  // 656: a SEFAZ suspende o emissor por cerca de 1 hora depois de recusas repetidas.
  if (r?.CodStatusRespostaSefaz === 656) {
    parts.push(`A SEFAZ bloqueou a emissão por excesso de tentativas recusadas. Espere ${NFE_BLOQUEIO_MIN} minutos sem emitir nenhuma nota; cada tentativa nesse tempo renova o bloqueio.`);
  }
  return [...new Set(parts.filter(Boolean))].join(" · ") || "A Brasil NFe recusou a nota sem dizer o motivo.";
}

/** Minutos de espera depois de um 656 (Consumo Indevido). */
export const NFE_BLOQUEIO_MIN = 60;

/** SEFAZ respondeu "lote em processamento": a nota ainda pode sair autorizada. */
export function isStillProcessing(code: number | undefined): boolean {
  return code === 103 || code === 105;
}
