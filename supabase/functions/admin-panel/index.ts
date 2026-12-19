import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.4";
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { buildNfePayload, cfopProblem, checkNfe, describeNfeError, hasNeighborhood, NFE_BLOQUEIO_MIN, isStillProcessing, mergeGroupOrders, deliveryDay, nfeFixes, type NfeInput } from "../_shared/nfe.ts";
import { archiveFiles, eventsFromBrasilNfe, lacksSimplesIbsCbs, missingEvents, summarizeNfeXml, type NfeStoredEvent } from "../_shared/nfe-archive.ts";

type AdminRole = "admin_owner" | "admin_manager";

type AdminPayload = {
  sub: string;
  role: AdminRole;
  exp?: number;
  iat?: number;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_JWT_SECRET = Deno.env.get("ADMIN_JWT_SECRET") ?? "";

if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !ADMIN_JWT_SECRET) {
  console.error("admin-panel: missing required secrets");
}

const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizePhone(input: string) {
  return (input || "").replace(/\D/g, "");
}

// Modelos de preço do Disk: o mesmo produto tem um preço para cada um.
const PRICE_MODELS = ["porta", "entrega", "shopping", "empresa"];
const priceModelOrNull = (value: unknown) =>
  typeof value === "string" && PRICE_MODELS.includes(value) ? value : null;

function digitsOrNull(value: unknown): string | null {
  const digits = typeof value === "string" ? value.replace(/\D/g, "") : "";
  return digits || null;
}

// Dados fiscais do cliente. Só entram os campos que vieram no payload, para
// que telas que não conhecem esses campos (o Novo pedido) não apaguem nada.
function customerFiscalFields(payload: Record<string, unknown>, type: "PF" | "PJ") {
  const fields: Record<string, unknown> = {};
  if ("cpf" in payload) fields.cpf = type === "PF" ? digitsOrNull(payload.cpf) : null;
  if ("ie" in payload) fields.ie = type === "PJ" ? digitsOrNull(payload.ie) : null;
  if ("ie_indicator" in payload) {
    const indicator = Number(payload.ie_indicator);
    fields.ie_indicator = type === "PJ" && [1, 2, 9].includes(indicator) ? indicator : null;
  }
  if ("legal_name" in payload) fields.legal_name = String(payload.legal_name ?? "").trim().slice(0, 150) || null;
  if ("price_model" in payload) fields.price_model = priceModelOrNull(payload.price_model);
  if ("notes" in payload) fields.notes = String(payload.notes ?? "").trim().slice(0, 2000) || null;
  return fields;
}

// Preço unitário do item. Vazio vira null, e o banco completa com o preço do
// produto (trigger order_items_default_price).
function toUnitPrice(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error("Preço do item inválido.");
  return Math.round(n * 100) / 100;
}

function formatCnpj(digits: string): string {
  return digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
}

type ImportRow = {
  name?: string; legal_name?: string; notes?: string; type?: string; ie_exempt?: boolean;
  phone?: string; cpf?: string; cnpj?: string; ie?: string; email?: string;
  address?: {
    street?: string; number?: string; neighborhood?: string; city?: string; state?: string;
    zip?: string; complement?: string; reference?: string;
  };
};

type ImportResult = {
  index: number;
  action: "insert" | "update" | "skip";
  name?: string;
  address?: "nova" | "adicional" | "existente" | "sem";
  reason?: string;
};

// Normaliza uma linha da planilha. CPF e CNPJ são reconhecidos pelo tamanho,
// não pela coluna, porque muita planilha traz os dois numa coluna só.
function normalizeImportRow(row: ImportRow) {
  const text = (v: unknown, max = 200) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
  let phone = text(row.phone, 30).replace(/\D/g, "");
  if (phone.length >= 12 && phone.startsWith("55")) phone = phone.slice(2);

  let cpf: string | null = null;
  let cnpj: string | null = null;
  for (const doc of [row.cpf, row.cnpj]) {
    const d = text(doc, 30).replace(/\D/g, "");
    if (d.length === 11 && !cpf) cpf = d;
    if (d.length === 14 && !cnpj) cnpj = d;
  }

  const a = row.address ?? {};
  const street = text(a.street);
  const number = text(a.number, 20);
  const zip = text(a.zip, 10).replace(/\D/g, "");

  // IE só com dígitos; "ISENTO" ou isento marcado vira indicador 2.
  // IE preenchida é contribuinte (1). Empresa sem IE e sem isenção fica sem
  // indicador, e a conferência da nota pede para completar.
  // "6,26714E+11" é IE que o Excel transformou em número e cortou: descarta.
  const ieText = text(row.ie, 20);
  const ie = /e\+/i.test(ieText) ? null : ieText.replace(/\D/g, "") || null;
  const ieIndicator = row.ie_exempt === true || /isent/i.test(ieText) ? 2
    : ie || row.ie_exempt === false ? 1
    : null;

  return {
    name: text(row.name, 100),
    legalName: text(row.legal_name, 150) || null,
    notes: text(row.notes, 2000) || null,
    type: row.type === "PJ" ? "PJ" : row.type === "PF" ? "PF" : null,
    phone: phone || null,
    cpf,
    cnpj,
    ie,
    ieIndicator,
    email: text(row.email, 100).toLowerCase() || null,
    address: street && number ? {
      street,
      number,
      neighborhood: text(a.neighborhood, 100),
      city: text(a.city, 100),
      state: text(a.state, 2).toUpperCase(),
      zip: zip.length === 8 ? zip : null,
      complement: text(a.complement) || null,
      reference: text(a.reference) || null,
    } : null,
  };
}

// ---- Nota fiscal (Brasil NFe) ----
// Ambiente fica em homologação (2, sem valor fiscal) até o secret NFE_AMBIENTE
// ser trocado para 1 de propósito, depois dos testes aprovados pelo contador.
const BRASILNFE_TOKEN = Deno.env.get("BRASILNFE_TOKEN") ?? "";
const NFE_AMBIENTE: 1 | 2 = Deno.env.get("NFE_AMBIENTE") === "1" ? 1 : 2;
const BRASILNFE_URL = "https://api.brasilnfe.com.br/services/Fiscal/";

class BrasilNfeOffline extends Error {}

async function brasilNfe<T>(method: string, body: unknown): Promise<T> {
  if (!BRASILNFE_TOKEN) {
    throw new Error("A emissão de nota ainda não foi configurada: falta o token da Brasil NFe.");
  }
  let res: Response;
  try {
    res = await fetch(BRASILNFE_URL + method, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Token: BRASILNFE_TOKEN },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    console.error("brasilnfe offline", method, err);
    throw new BrasilNfeOffline("A Brasil NFe não respondeu.");
  }
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* resposta em texto puro */ }
  if (!res.ok) {
    console.error("brasilnfe http", method, res.status, text.slice(0, 500));
    const detail = typeof data === "object" && data ? describeNfeError(data as Record<string, never>) : String(text).slice(0, 300);
    throw new Error(`Brasil NFe recusou a requisição (${res.status}): ${detail}`);
  }
  return data as T;
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Município oficial do CEP (ViaCEP): código IBGE, nome e UF. */
async function lookupCep(zip: string): Promise<{ ibge: string; city: string; uf: string } | null> {
  try {
    const res = await fetch(`https://viacep.com.br/ws/${zip}/json/`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ibge && data?.localidade && data?.uf
      ? { ibge: String(data.ibge), city: String(data.localidade), uf: String(data.uf) }
      : null;
  } catch {
    return null;
  }
}

// Endereço da nota. Pedido antigo, com endereço sem CEP, usa o CEP do mesmo
// endereço no cadastro do cliente, se existir. Com CEP, o município, a UF e o
// código IBGE vêm do CEP (ViaCEP) e ficam salvos: o cadastro completa
// "Santo André" quando a cidade fica em branco, e já saiu nota com "Santo
// André" e o código de Mauá. Sem resposta do ViaCEP, fica o que está salvo.
async function completeNfeAddress(addr: any, customerAddresses: any[] | undefined) {
  if (addr && !digitsOrNull(addr.zip)) {
    const twin = customerAddresses?.find((a: any) =>
      digitsOrNull(a.zip) && normalizeSearch(a.street || "") === normalizeSearch(addr.street || "") &&
      String(a.number || "").trim() === String(addr.number || "").trim());
    if (twin) {
      addr.zip = twin.zip;
      addr.ibge_code = addr.ibge_code || twin.ibge_code;
    }
  }

  if (addr && digitsOrNull(addr.zip)?.length === 8) {
    const cep = await lookupCep(digitsOrNull(addr.zip)!);
    if (cep && (cep.ibge !== addr.ibge_code || cep.city !== addr.city || cep.uf !== addr.state)) {
      addr.ibge_code = cep.ibge;
      addr.city = cep.city;
      addr.state = cep.uf;
      if (addr.id) {
        await adminClient.from("addresses").update({ ibge_code: cep.ibge, city: cep.city, state: cep.uf }).eq("id", addr.id);
      }
    }
  }
}

const NFE_CUSTOMER_SELECT = `id, name, legal_name, type, cpf, cnpj, ie, ie_indicator, email, phone,
  addresses(id, street, number, neighborhood, city, state, zip, complement, ibge_code, is_primary)`;
const NFE_ITEMS_SELECT = "order_items(qty, unit_price, product_id, products(name, ncm, cest, cfop, cst_csosn, pis_cofins_cst, origem, unidade, tax_group))";
const NFE_PAYMENT_SELECT = "fulfillment_type, total_amount, payment_method, payment_method_2, payment_amount_1, payment_amount_2, is_split_payment, payment_due_date, paid_at";

const nfePayment = (o: any): NfeInput["payment"] => ({
  method: o.payment_method,
  method2: o.payment_method_2,
  amount1: o.payment_amount_1,
  amount2: o.payment_amount_2,
  isSplit: !!o.is_split_payment,
  dueDate: o.payment_due_date,
  paidAt: o.paid_at,
});

const nfeCustomer = (c: any): NfeInput["customer"] => c ? {
  name: c.name, legalName: c.legal_name, type: c.type, cpf: c.cpf, cnpj: c.cnpj, ie: c.ie,
  ieIndicator: c.ie_indicator, email: c.email, phone: c.phone,
} : null;

const nfeAddress = (addr: any): NfeInput["address"] => addr ? {
  street: addr.street, number: addr.number, neighborhood: addr.neighborhood, city: addr.city,
  state: addr.state, zip: addr.zip, complement: addr.complement, ibge: addr.ibge_code,
} : null;

const nfeItems = (o: any): NfeInput["items"] => (o.order_items ?? []).map((i: any) => ({
  productId: i.product_id,
  name: i.products?.name ?? "Produto",
  qty: i.qty,
  unitPrice: i.unit_price,
  ncm: i.products?.ncm ?? null,
  cest: i.products?.cest ?? null,
  cfop: i.products?.cfop ?? null,
  cstCsosn: i.products?.cst_csosn ?? null,
  pisCofinsCst: i.products?.pis_cofins_cst ?? null,
  origem: i.products?.origem ?? 0,
  unidade: i.products?.unidade ?? "UN",
  taxGroup: i.products?.tax_group ?? null,
}));

// Junta pedido, cliente, endereço e produtos no formato do montador da nota.
// Retirada usa o endereço principal do cliente.
async function loadNfeInput(orderId: string): Promise<NfeInput> {
  const { data: o, error } = await adminClient
    .from("orders")
    .select(`
      id, channel, ${NFE_PAYMENT_SELECT},
      customers(${NFE_CUSTOMER_SELECT}),
      addresses(id, street, number, neighborhood, city, state, zip, complement, ibge_code),
      ${NFE_ITEMS_SELECT}
    `)
    .eq("id", orderId)
    .order("created_at", { referencedTable: "customers.addresses", ascending: false })
    .single();
  if (error) throw error;
  const order = o as any;
  const c = order.customers;
  const addr = order.addresses
    ?? c?.addresses?.find((a: any) => a.is_primary)
    ?? c?.addresses?.[0]
    ?? null;
  await completeNfeAddress(addr, c?.addresses);

  return {
    orderId: order.id,
    customerId: c?.id ?? null,
    addressId: addr?.id ?? null,
    channel: order.channel,
    fulfillmentType: order.fulfillment_type,
    totalAmount: order.total_amount,
    payment: nfePayment(order),
    customer: nfeCustomer(c),
    address: nfeAddress(addr),
    items: nfeItems(order),
  };
}

// Nota agrupada: um destinatário (o cliente do agrupamento) e os itens de
// todos os pedidos somados. O id do agrupamento faz o papel do id do pedido
// (IdentificadorInterno na Brasil NFe).
async function loadGroupNfeInput(groupId: string): Promise<NfeInput> {
  const { data: g, error } = await adminClient
    .from("invoice_groups")
    .select(`id, address_id, dissolved_at, customers(${NFE_CUSTOMER_SELECT}), invoice_group_orders(order_id)`)
    .eq("id", groupId)
    .order("created_at", { referencedTable: "customers.addresses", ascending: false })
    .single();
  if (error) throw error;
  const group = g as any;
  if (group.dissolved_at) throw new Error("Este agrupamento foi desfeito.");

  const orderIds = ((group.invoice_group_orders ?? []) as { order_id: string }[]).map((l) => l.order_id);
  const orders: any[] = [];
  // Em lotes: centenas de ids numa URL só passam do limite do gateway.
  for (let i = 0; i < orderIds.length; i += 80) {
    const { data, error: ordErr } = await adminClient
      .from("orders")
      .select(`id, created_at, delivery_date, notes, ${NFE_PAYMENT_SELECT}, ${NFE_ITEMS_SELECT}`)
      .in("id", orderIds.slice(i, i + 80));
    if (ordErr) throw ordErr;
    orders.push(...(data ?? []));
  }

  const c = group.customers;
  const addr = c?.addresses?.find((a: any) => a.id === group.address_id)
    ?? c?.addresses?.find((a: any) => a.is_primary)
    ?? c?.addresses?.[0]
    ?? null;
  await completeNfeAddress(addr, c?.addresses);

  const merged = mergeGroupOrders(orders.map((o) => ({
    id: o.id,
    date: deliveryDay(o),
    fulfillmentType: o.fulfillment_type,
    totalAmount: o.total_amount,
    payment: nfePayment(o),
    items: nfeItems(o),
  })));

  return {
    orderId: group.id,
    customerId: c?.id ?? null,
    addressId: addr?.id ?? null,
    // Venda faturada no mês, sem presença definida: indicador 9 (outros).
    channel: "agrupado",
    payment: { method: null, method2: null, amount1: null, amount2: null, isSplit: false, dueDate: null, paidAt: null },
    customer: nfeCustomer(c),
    address: nfeAddress(addr),
    ...merged,
  };
}

// A nota é de um pedido ou de uma nota agrupada (payload com groupId).
// Pedido que está numa nota agrupada não emite nota própria.
async function loadInvoiceTarget(payload: any): Promise<{ input: NfeInput; groupId: string | null; blocked: string | null }> {
  const groupId = payload?.groupId ? String(payload.groupId) : null;
  if (groupId) return { input: await loadGroupNfeInput(groupId), groupId, blocked: null };

  const orderId = String(payload?.orderId || "");
  const input = await loadNfeInput(orderId);
  const { data: link, error } = await adminClient
    .from("invoice_group_orders")
    .select("group_id")
    .eq("order_id", orderId)
    .maybeSingle();
  if (error) throw error;
  return {
    input,
    groupId: null,
    blocked: link ? "Este pedido está numa nota agrupada. Emita pelo botão Nota agrupada, na aba Pedidos." : null,
  };
}

type NfeResponse = {
  ReturnNF?: {
    Numero?: number; Serie?: number; ChaveNF?: string; NumeroProtocolo?: string;
    CodStatusRespostaSefaz?: number; DsStatusRespostaSefaz?: string; Ok?: boolean;
  };
  Base64Xml?: string;
  Error?: string;
  Avisos?: string[];
  erros?: { codigo?: string; descricao?: string; correcao?: string }[];
};

type NfeEvent = { Status?: number; DsMotivo?: string; Error?: string; CodStatusRespostaSefaz?: number };

const INVOICE_COLUMNS = "id, order_id, group_id, environment, status, numero, serie, chave, protocolo, sefaz_code, message, total, correction_seq, created_at, updated_at, authorized_at, cancelled_at";

async function updateInvoice(id: string, patch: Record<string, unknown>) {
  const { data, error } = await adminClient
    .from("invoices")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select(INVOICE_COLUMNS)
    .single();
  if (error) throw error;
  return data;
}

/** Busca na Brasil NFe o XML do cancelamento e das cartas de correção da nota
 *  e guarda em invoices.events. Com a Chave, o BuscarEventos já devolve o XML. */
async function saveInvoiceEvents(inv: { id: string; chave: string | null; environment: number }): Promise<NfeStoredEvent[]> {
  if (!inv.chave) return [];
  const resp = await brasilNfe<Parameters<typeof eventsFromBrasilNfe>[0] & { Error?: string }>(
    "BuscarEventos",
    { TipoAmbiente: inv.environment, Chave: inv.chave },
  );
  const events = eventsFromBrasilNfe(resp, decodeBase64Utf8);
  if (events.length) {
    const { error } = await adminClient.from("invoices").update({ events }).eq("id", inv.id);
    if (error) throw error;
  }
  return events;
}

async function getInvoice(id: string) {
  const { data, error } = await adminClient.from("invoices").select("*").eq("id", id).single();
  if (error) throw error;
  return data as any;
}

function normalizeSearch(str: string): string {
  return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

// A function roda em UTC. Vencimento e recebimento são sempre no dia de São Paulo.
// Brasil sem horário de verão desde 2019: o dia de São Paulo começa às 03:00 UTC.
const SAO_PAULO_OFFSET = "-03:00";

function todayInSaoPaulo(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

function isValidDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// Vírgula e parênteses quebram a sintaxe do or() do PostgREST.
function sanitizeSearch(input: unknown): string {
  return typeof input === "string"
    ? input.replace(/[,()*%]/g, " ").trim().slice(0, 60)
    : "";
}

const PAYMENT_METHODS = ["cash", "pix", "card"];

function toAmount(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} inválido.`);
  return n > 0 ? n : null;
}

// Normaliza o bloco de pagamento de um pedido. Passa por aqui tanto a edição
// completa quanto a troca avulsa da forma de pagamento, para que um pedido
// nunca fique meio dividido e meio simples no banco — que era a origem das
// divergências no relatório de caixa.
function normalizePaymentUpdate(input: Record<string, unknown>) {
  const method = input.payment_method ? String(input.payment_method) : null;
  const method2 = input.payment_method_2 ? String(input.payment_method_2) : null;
  const isSplit = input.is_split_payment === true;

  if (method && !PAYMENT_METHODS.includes(method)) throw new Error("Forma de pagamento inválida.");
  if (method2 && !PAYMENT_METHODS.includes(method2)) throw new Error("Segunda forma de pagamento inválida.");

  const total = toAmount(input.total_amount, "Valor total");
  const change1 = toAmount(input.change_for, "Troco");
  const change2 = toAmount(input.change_for_2, "Troco da segunda forma");

  if (!isSplit) {
    return {
      payment_method: method,
      payment_method_2: null,
      payment_amount_1: null,
      payment_amount_2: null,
      total_amount: total,
      change_for: method === "cash" ? change1 : null,
      change_for_2: null,
      is_split_payment: false,
    };
  }

  if (!method || !method2) throw new Error("Pagamento dividido exige as duas formas de pagamento.");
  if (method === method2) throw new Error("As duas formas de pagamento devem ser diferentes.");

  const amt1 = toAmount(input.payment_amount_1, "Valor da primeira forma");
  const amt2 = toAmount(input.payment_amount_2, "Valor da segunda forma");
  if (!amt1 || !amt2) throw new Error("Informe o valor de cada forma de pagamento.");
  if (total !== null && Math.abs(amt1 + amt2 - total) > 0.01) {
    throw new Error("A soma das duas formas deve ser igual ao total do pedido.");
  }

  return {
    payment_method: method,
    payment_method_2: method2,
    payment_amount_1: amt1,
    payment_amount_2: amt2,
    total_amount: total ?? amt1 + amt2,
    change_for: method === "cash" ? change1 : null,
    change_for_2: method2 === "cash" ? change2 : null,
    is_split_payment: true,
  };
}

// Saiu o PIX do pedido, sai junto a marcação de PIX pago: senão o badge fica
// verde num pedido que agora é dinheiro.
function pixResetFields(fields: { payment_method: string | null; payment_method_2: string | null }) {
  const hasPix = fields.payment_method === "pix" || fields.payment_method_2 === "pix";
  return hasPix ? {} : { pix_paid: false, pix_paid_at: null };
}

async function verifyJWT(token: string, secret: string): Promise<AdminPayload | null> {
  try {
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) return null;

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );

    const signatureBytes = Uint8Array.from(
      atob(signature.replace(/-/g, "+").replace(/_/g, "/")),
      (c) => c.charCodeAt(0),
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes,
      encoder.encode(`${header}.${payload}`),
    );

    if (!valid) return null;

    const decoded = JSON.parse(atob(payload)) as AdminPayload;
    if (!decoded?.sub || !decoded?.role) return null;
    if (decoded.exp && Date.now() / 1000 > decoded.exp) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function authenticate(req: Request) {
  const token = req.headers.get("x-admin-token") || "";
  const payload = await verifyJWT(token, ADMIN_JWT_SECRET);

  if (!payload) return null;

  const { data: adminUser, error } = await adminClient
    .from("admin_users")
    .select("username, role, is_active")
    .eq("username", payload.sub)
    .maybeSingle();

  if (error || !adminUser || !adminUser.is_active) return null;

  return {
    username: adminUser.username as string,
    role: adminUser.role as AdminRole,
  };
}

async function upsertCustomerByPhone(payload: {
  id?: string;
  name: string;
  phone: string;
  type: "PF" | "PJ";
  cnpj?: string | null;
  email?: string | null;
}, fiscal: Record<string, unknown> = {}) {
  const cleanPhone = normalizePhone(payload.phone);
  if (!cleanPhone) throw new Error("Telefone é obrigatório");

  if (payload.id) {
    const { data, error } = await adminClient
      .from("customers")
      .update({
        name: payload.name,
        phone: cleanPhone,
        type: payload.type,
        cnpj: payload.type === "PJ" ? payload.cnpj || null : null,
        email: payload.email || null,
        ...fiscal,
      })
      .eq("id", payload.id)
      .select("*")
      .single();

    if (error) throw error;
    return data;
  }

  const { data: existing } = await adminClient
    .from("customers")
    .select("id")
    .eq("phone", cleanPhone)
    .eq("type", payload.type)
    .maybeSingle();

  if (existing?.id) {
    const { data, error } = await adminClient
      .from("customers")
      .update({
        name: payload.name,
        cnpj: payload.type === "PJ" ? payload.cnpj || null : null,
        email: payload.email || null,
        ...fiscal,
      })
      .eq("id", existing.id)
      .select("*")
      .single();

    if (error) throw error;
    return data;
  }

  const { data, error } = await adminClient
    .from("customers")
    .insert({
      name: payload.name,
      phone: cleanPhone,
      type: payload.type,
      cnpj: payload.type === "PJ" ? payload.cnpj || null : null,
      email: payload.email || null,
      ...fiscal,
    })
    .select("*")
    .single();

  if (error) throw error;
  return data;
}

// Erro do Supabase vem como objeto simples. O de regra de negócio (RAISE nas
// funções do banco, código P0001) vira Error para chegar ao usuário.
function dbError(e: { code?: string; message?: string }) {
  return e?.code === "P0001" ? new Error(e.message) : e;
}

// ---- Nota agrupada ----
// Rua sem o "Rua"/"Av." da frente e sem acento: "R. Bresser" e "bresser" batem.
const streetKey = (street: string) =>
  normalizeSearch(street || "")
    .replace(/^(rua|r\.?|avenida|av\.?|travessa|tv\.?|alameda|al\.?)\s+/, "")
    .replace(/\s+/g, " ");

// Complemento comparável: "apto 04" e "apt 4" viram "4"; "Bloco B ap 12" vira "b 12".
const complementKey = (c: string | null | undefined) =>
  normalizeSearch(c || "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !/^(apartamento|apto|apt|ap|casa|cs|bloco|bl|torre|loja|lj|sala|sl|n|no|numero)$/.test(t))
    .map((t) => (/^\d+$/.test(t) ? String(Number(t)) : t))
    .join(" ");

const ACTIVE_INVOICE = ["processando", "autorizada"];

// O vínculo pedido -> agrupamento é único (order_id UNIQUE), e o PostgREST
// devolve relação um-para-um como objeto, não lista.
const asList = <T>(v: T | T[] | null | undefined): T[] => (Array.isArray(v) ? v : v ? [v] : []);

type GroupOrderRow = {
  id: string;
  created_at: string;
  /** Dia da entrega (AAAA-MM-DD), o mesmo que sai na nota. */
  delivered_on: string;
  /** Pedido ligado ao cliente da nota; os outros são do mesmo endereço, sem cliente. */
  linked: boolean;
  status: string;
  total: number;
  address: string | null;
  items: string;
  a_prazo: boolean;
};

const orderTotal = (o: any) =>
  o.total_amount != null
    ? Number(o.total_amount)
    : Math.round(((o.order_items ?? []) as any[]).reduce((s, i) => s + i.qty * Number(i.unit_price ?? 0) * 100, 0)) / 100;

const groupOrderRow = (o: any, customerId?: string): GroupOrderRow => ({
  id: o.id,
  created_at: o.created_at,
  delivered_on: deliveryDay(o),
  linked: !customerId || o.customer_id === customerId,
  status: o.status,
  total: orderTotal(o),
  address: o.addresses
    ? `${o.addresses.street}, ${o.addresses.number}${o.addresses.complement?.trim() ? ` (${o.addresses.complement.trim().replace(/\s+/g, " ")})` : ""}`
    : null,
  items: ((o.order_items ?? []) as any[]).map((i) => `${i.qty}x ${i.products?.name ?? "Produto"}`).join(", "),
  a_prazo: !!o.payment_due_date && !o.paid_at,
});

const GROUP_ORDER_SELECT = `id, created_at, delivery_date, notes, status, customer_id, total_amount, payment_due_date, paid_at,
  addresses(street, number, complement), order_items(qty, unit_price, products(name)),
  invoices(environment, status), invoice_group_orders(group_id)`;

// Pedido livre para entrar numa nota agrupada: não cancelado, fora de outro
// agrupamento e sem nota própria viva no ambiente atual.
const groupable = (o: any) =>
  o.status !== "cancelado" &&
  !asList(o.invoice_group_orders).length &&
  !((o.invoices ?? []) as any[]).some((i) => i.environment === NFE_AMBIENTE && ACTIVE_INVOICE.includes(i.status));

// Pedidos do período que podem ir para a nota agrupada do cliente: os
// vinculados a ele e os feitos num endereço dele sem cliente vinculado (no
// Disk muito pedido fica só com rua e número). Endereço que outro cliente
// também usa (condomínio, shopping: as lojas do Grand Plaza são todas
// Av. Industrial, 600) só puxa pedido sem cliente com o mesmo complemento.
async function groupCandidates(customerId: string, dateStart: string, dateEnd: string): Promise<GroupOrderRow[]> {
  const { data: own, error: ownErr } = await adminClient.from("addresses").select("street, number, complement").eq("customer_id", customerId);
  if (ownErr) throw ownErr;

  const addressIds = new Set<string>();
  const seen = new Set<string>();
  for (const a of own ?? []) {
    const number = String(a.number || "").trim();
    const key = streetKey(a.street);
    if (!number || !key || seen.has(`${key}|${number}`)) continue;
    seen.add(`${key}|${number}`);
    const { data: same, error } = await adminClient
      .from("addresses")
      .select("id, street, number, complement, customer_id")
      .ilike("number", `${number}%`)
      .limit(1000);
    if (error) throw error;
    const here = (same ?? []).filter((x) => String(x.number || "").trim() === number && streetKey(x.street) === key);
    if (here.some((x) => x.customer_id && x.customer_id !== customerId)) {
      const mine = new Set(
        (own ?? [])
          .filter((o) => String(o.number || "").trim() === number && streetKey(o.street) === key)
          .map((o) => complementKey(o.complement))
          .filter(Boolean),
      );
      for (const x of here) {
        if ((!x.customer_id || x.customer_id === customerId) && mine.has(complementKey(x.complement))) addressIds.add(x.id);
      }
      continue;
    }
    for (const x of here) addressIds.add(x.id);
  }

  const filters = [`customer_id.eq.${customerId}`];
  if (addressIds.size) filters.push(`address_id.in.(${[...addressIds].join(",")})`);
  const { data, error } = await adminClient
    .from("orders")
    .select(GROUP_ORDER_SELECT)
    .or(filters.join(","))
    .gte("created_at", `${dateStart}T00:00:00${SAO_PAULO_OFFSET}`)
    .lte("created_at", `${dateEnd}T23:59:59.999${SAO_PAULO_OFFSET}`)
    .order("created_at")
    .limit(1000);
  if (error) throw error;
  return ((data ?? []) as any[])
    .filter((o) => (!o.customer_id || o.customer_id === customerId) && groupable(o))
    .map((o) => groupOrderRow(o, customerId))
    .sort((a, b) => a.delivered_on.localeCompare(b.delivered_on) || a.created_at.localeCompare(b.created_at));
}

const GROUP_SELECT = `id, created_at, created_by, address_id,
  customers(id, name, legal_name, type, cpf, cnpj, addresses(id, street, number, neighborhood, city, is_primary)),
  invoice_group_orders(orders(id, created_at, delivery_date, notes, status, customer_id, total_amount, payment_due_date, paid_at,
    addresses(street, number, complement), order_items(qty, unit_price, products(name)))),
  invoices(id, status, numero, serie, environment, message, created_at)`;

const groupRow = (g: any) => {
  const orders = ((g.invoice_group_orders ?? []) as any[])
    .map((l) => l.orders)
    .filter(Boolean)
    .map((o: any) => groupOrderRow(o))
    .sort((a, b) => a.delivered_on.localeCompare(b.delivered_on) || a.created_at.localeCompare(b.created_at));
  return {
    id: g.id,
    created_at: g.created_at,
    created_by: g.created_by,
    address_id: g.address_id,
    customer: g.customers,
    orders,
    total: Math.round(orders.reduce((s, o) => s + o.total * 100, 0)) / 100,
    invoices: g.invoices ?? [],
  };
};

// ---- Entradas e saídas ----
// Categorias dos lançamentos à mão. Vendas entram sozinhas, pelo caixa.
const FINANCE_CATEGORIES: Record<"entrada" | "saida", string[]> = {
  saida: ["fornecedor", "combustivel", "salarios", "aluguel", "contas", "manutencao", "impostos", "outras_saidas"],
  entrada: ["venda_avulsa", "aporte", "outras_entradas"],
};

// ---- Estoque ----
// O status muda pelo banco (set_orders_status): o gatilho baixa ou devolve o
// estoque na mesma transação. Devolve os pedidos que não mudaram e o motivo.
async function setOrdersStatus(orderIds: string[], status: string, by: string) {
  const { data, error } = await adminClient.rpc("set_orders_status", {
    p_order_ids: orderIds,
    p_status: status,
    p_created_by: by,
  });
  if (error) throw error;
  return ((data as { order_id: string; ok: boolean; error?: string }[] | null) ?? [])
    .filter((r) => !r.ok)
    .map((r) => ({ id: r.order_id, error: r.error || "Não foi possível mudar o status." }));
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

  const admin = await authenticate(req);
  if (!admin) {
    return json({ error: "Sem permissão para executar esta ação. Verifique se você está logado como admin." }, 401);
  }

  try {
    const { action, payload } = await req.json();

    if (action === "orders.list") {
      const page = Math.max(0, Number(payload?.page ?? 0) | 0);
      // Até 1000 por página (o teto do PostgREST): o painel busca as páginas em
      // paralelo e com menos chamadas.
      const pageSize = Math.min(1000, Math.max(1, Number(payload?.pageSize ?? 50) | 0));
      const from = page * pageSize;
      const to = from + pageSize - 1;
      // Janela de datas (criação do pedido). O painel abre com os últimos
      // 4 meses e só busca os mais antigos quando o período pede.
      const since = isValidDate(payload?.since) ? payload.since : null;
      const until = isValidDate(payload?.until) ? payload.until : null;
      // Pedidos específicos: o painel atualiza só o que acabou de mudar.
      const ids = Array.isArray(payload?.ids)
        ? (payload.ids as unknown[]).filter((v): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v)).slice(0, 100)
        : null;

      let listQuery = adminClient
        .from("orders")
        .select(`
          id, channel, delivery_date, delivery_time, status, notes, price_model, created_at, fulfillment_type, payment_method, payment_method_2, payment_amount_1, payment_amount_2, change_for_2, is_split_payment, total_amount, change_for, rider_id, pix_paid, pix_paid_at, em_rota_at, updated_at, updated_by, scheduled_date, scheduled_time, reminder_enabled, reminder_dismissed, payment_due_date, paid_at, paid_by,
          customers(id, name, phone, cnpj, type),
          addresses(street, number, neighborhood, city, complement, reference, zip, ibge_code),
          order_items(qty, product_id, unit_price, products(name)),
          invoices(id, status, numero, serie, environment, message, created_at),
          invoice_group_orders(group_id)
        `, { count: "exact" });
      if (since) listQuery = listQuery.gte("created_at", `${since}T00:00:00${SAO_PAULO_OFFSET}`);
      if (until) listQuery = listQuery.lte("created_at", `${until}T23:59:59.999${SAO_PAULO_OFFSET}`);
      if (ids) listQuery = listQuery.in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
      // id desempata: páginas buscadas em paralelo não repetem nem pulam pedido.
      const { data, error, count } = await listQuery
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
      if (error) throw error;

      // Enrich with rider name
      const riderIds = [...new Set((data || []).map((o: any) => o.rider_id).filter(Boolean))];
      let ridersMap: Record<string, string> = {};
      if (riderIds.length > 0) {
        const { data: ridersData } = await adminClient.from("delivery_riders").select("id, name").in("id", riderIds);
        (ridersData || []).forEach((r: any) => { ridersMap[r.id] = r.name; });
      }
      const enriched = (data || []).map((o: any) => ({
        ...o,
        invoice_group_orders: asList(o.invoice_group_orders),
        rider_name: o.rider_id ? ridersMap[o.rider_id] || "—" : undefined,
      }));
      return json({ data: { rows: enriched, total: count ?? 0, page, pageSize } });
    }

    if (action === "orders.updateStatus") {
      const orderId = payload?.orderId as string;
      const newStatus = payload?.status as string;
      if (!orderId || !newStatus) throw new Error("Pedido/status inválido");

      // Status e estoque juntos: em rota ou entregue baixa, cancelado devolve.
      const failed = await setOrdersStatus([orderId], newStatus, admin.username);
      if (failed.length) throw new Error(failed[0].error);
      return json({ ok: true });
    }

    if (action === "orders.createAdmin") {
      const channel = (payload?.channel || "admin") as "admin" | "ligacao" | "whatsapp";
      const customer = payload?.customer;
      const address = payload?.address;
      const items = payload?.items as { product_id: string; qty: number; unit_price?: number | null }[];
      const fulfillmentType = payload?.fulfillment_type || "delivery";
      const paymentMethod = payload?.payment_method || null;
      const paymentMethod2 = payload?.payment_method_2 || null;
      const paymentAmount1 = payload?.payment_amount_1 ?? null;
      const paymentAmount2 = payload?.payment_amount_2 ?? null;
      const isSplitPayment = !!payload?.is_split_payment;
      const totalAmount = payload?.total_amount ?? null;
      const changeFor = payload?.change_for ?? null;
      const changeFor2 = payload?.change_for_2 ?? null;
      const paymentDueDate = payload?.payment_due_date || null;

      if (paymentDueDate && !isValidDate(paymentDueDate)) {
        throw new Error("Data de vencimento inválida.");
      }

      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("Selecione ao menos um produto.");
      }
      const itemPrices = items.map((item) => toUnitPrice(item.unit_price));

      let customerId: string | null = null;
      let addressId: string | null = null;

      // Cliente escolhido na busca entra pelo id: cliente sem telefone (comum
      // em loja de shopping) também fica vinculado ao pedido. O endereço
      // escolhido é reaproveitado; endereço digitado vira um novo do cliente.
      if (payload?.customer_id) {
        const { data: existingCustomer, error: custErr } = await adminClient
          .from("customers")
          .select("id, addresses(id)")
          .eq("id", payload.customer_id)
          .single();
        if (custErr || !existingCustomer) throw new Error("Cliente não encontrado.");
        customerId = existingCustomer.id;
        const ownAddresses = (existingCustomer.addresses ?? []) as { id: string }[];

        if (fulfillmentType === "delivery") {
          if (payload?.address_id && ownAddresses.some((a) => a.id === payload.address_id)) {
            addressId = payload.address_id;
            const fill: Record<string, unknown> = {};
            if (digitsOrNull(address?.zip)) fill.zip = digitsOrNull(address?.zip);
            if (digitsOrNull(address?.ibge_code)) fill.ibge_code = digitsOrNull(address?.ibge_code);
            if (Object.keys(fill).length) await adminClient.from("addresses").update(fill).eq("id", addressId);
          } else if (address?.street && address?.number) {
            const { data: addressRow, error: addressError } = await adminClient
              .from("addresses")
              .insert({
                customer_id: customerId,
                street: address.street,
                number: address.number,
                neighborhood: address.neighborhood || "—",
                city: address.city || "Santo André",
                state: address.state || "SP",
                complement: address.complement || null,
                zip: digitsOrNull(address.zip),
                ibge_code: digitsOrNull(address.ibge_code),
                is_primary: ownAddresses.length === 0,
              })
              .select("id")
              .single();
            if (addressError) throw addressError;
            addressId = addressRow.id;
          }
        }
      } else if (customer?.name && customer?.phone) {
        const customerRow = await upsertCustomerByPhone({
          name: customer.name,
          phone: customer.phone,
          type: customer.type || "PF",
          cnpj: customer.cnpj,
          email: customer.email,
        });
        customerId = customerRow.id;

        // Address with customer
        if (address?.street && address?.number && fulfillmentType === "delivery") {
          const { data: addressRow, error: addressError } = await adminClient
            .from("addresses")
            .insert({
              customer_id: customerRow.id,
              street: address.street,
              number: address.number,
              neighborhood: address.neighborhood || "—",
              city: address.city || "Santo André",
              state: address.state || "SP",
              complement: address.complement || null,
              zip: digitsOrNull(address.zip),
              ibge_code: digitsOrNull(address.ibge_code),
              is_primary: true,
            })
            .select("id")
            .single();

          if (addressError) throw addressError;
          addressId = addressRow.id;
        }
      } else if (address?.street && address?.number && fulfillmentType === "delivery") {
        // Address WITHOUT customer (no phone) — save address with null customer_id
        const { data: addressRow, error: addressError } = await adminClient
          .from("addresses")
          .insert({
            customer_id: null,
            street: address.street,
            number: address.number,
            neighborhood: address.neighborhood || "—",
            city: address.city || "Santo André",
            state: address.state || "SP",
            complement: address.complement || null,
            zip: digitsOrNull(address.zip),
            ibge_code: digitsOrNull(address.ibge_code),
          })
          .select("id")
          .single();

        if (addressError) throw addressError;
        addressId = addressRow.id;
      }

      const scheduledDate = payload?.scheduled_date || payload?.delivery_date || null;
      const scheduledTime = payload?.scheduled_time || payload?.delivery_time || null;

      const { data: order, error: orderError } = await adminClient
        .from("orders")
        .insert({
          channel,
          customer_id: customerId,
          address_id: addressId,
          notes: payload?.notes || null,
          delivery_date: payload?.delivery_date || null,
          delivery_time: payload?.delivery_time || null,
          status: "novo",
          fulfillment_type: fulfillmentType,
          payment_method: paymentMethod,
          payment_method_2: paymentMethod2,
          payment_amount_1: paymentAmount1,
          payment_amount_2: paymentAmount2,
          is_split_payment: isSplitPayment,
          total_amount: totalAmount,
          change_for: changeFor,
          change_for_2: changeFor2,
          scheduled_date: scheduledDate,
          scheduled_time: scheduledTime,
          payment_due_date: paymentDueDate,
          price_model: priceModelOrNull(payload?.price_model),
        })
        .select("id")
        .single();

      if (orderError) throw orderError;

      const { error: itemsError } = await adminClient.from("order_items").insert(
        items.map((item, i) => ({
          order_id: order.id,
          product_id: item.product_id,
          qty: item.qty,
          unit_price: itemPrices[i],
        })),
      );

      if (itemsError) throw itemsError;

      return json({ data: { order_id: order.id, customer_id: customerId } });
    }

    // ---- Contas a receber ----
    // Conta a receber = pedido com vencimento definido e ainda não recebido.
    // O pedido segue seu fluxo normal de entrega; só o dinheiro fica pendente.

    if (action === "receivables.list") {
      const view = payload?.view === "paid" ? "paid" : "open";
      const page = Math.max(0, Number(payload?.page ?? 0) | 0);
      const pageSize = Math.min(200, Math.max(1, Number(payload?.pageSize ?? 50) | 0));
      const from = page * pageSize;
      const to = from + pageSize - 1;
      const today = todayInSaoPaulo();

      const dateStart = isValidDate(payload?.dateStart) ? payload.dateStart : null;
      const dateEnd = isValidDate(payload?.dateEnd) ? payload.dateEnd : null;
      const search = sanitizeSearch(payload?.search);

      // Com busca o join precisa ser inner, senão o pedido entra na lista
      // mesmo quando o cliente não bate com o termo.
      const customersEmbed = search
        ? "customers!inner(id, name, phone, cnpj, type)"
        : "customers(id, name, phone, cnpj, type)";

      let query = adminClient
        .from("orders")
        .select(`
          id, status, channel, created_at, delivery_date, delivery_time, fulfillment_type,
          scheduled_date, scheduled_time, total_amount, payment_method, payment_method_2,
          payment_amount_1, payment_amount_2, is_split_payment, change_for, change_for_2,
          payment_due_date, paid_at, paid_by, notes, updated_at, updated_by,
          ${customersEmbed},
          addresses(street, number, neighborhood, city, complement, reference),
          order_items(qty, product_id, products(name))
        `, { count: "exact" })
        .neq("status", "cancelado")
        .not("payment_due_date", "is", null);

      if (search) {
        const digits = search.replace(/\D/g, "");
        const terms = [`name.ilike.%${search}%`];
        terms.push(digits.length >= 3 ? `phone.ilike.%${digits}%` : `phone.ilike.%${search}%`);
        query = query.or(terms.join(","), { foreignTable: "customers" });
      }

      if (view === "paid") {
        query = query.not("paid_at", "is", null).order("paid_at", { ascending: false });
        if (dateStart) query = query.gte("paid_at", dateStart);
        if (dateEnd) query = query.lte("paid_at", dateEnd);
      } else {
        query = query.is("paid_at", null).order("payment_due_date", { ascending: true });
      }

      const { data, error, count } = await query.range(from, to);
      if (error) throw error;

      const { data: summaryRows, error: summaryError } = await adminClient.rpc("get_receivables_summary", {
        date_start: dateStart,
        date_end: dateEnd,
        search: search || null,
      });
      if (summaryError) throw summaryError;

      const raw = (summaryRows as any[] | null)?.[0] ?? {};
      const summary = {
        open_total: Number(raw.open_total ?? 0),
        open_count: Number(raw.open_count ?? 0),
        due_today_total: Number(raw.due_today_total ?? 0),
        due_today_count: Number(raw.due_today_count ?? 0),
        late_total: Number(raw.late_total ?? 0),
        late_count: Number(raw.late_count ?? 0),
        received_total: Number(raw.received_total ?? 0),
        received_count: Number(raw.received_count ?? 0),
      };

      return json({ data: { rows: data || [], total: count ?? 0, page, pageSize, today, summary } });
    }

    if (action === "receivables.markPaid") {
      const orderId = payload?.orderId as string;
      if (!orderId) throw new Error("Pedido inválido.");

      const paidAt = payload?.paidAt || todayInSaoPaulo();
      if (!isValidDate(paidAt)) throw new Error("Data do recebimento inválida.");

      const { data: order, error: fetchError } = await adminClient
        .from("orders")
        .select("id, status, total_amount, payment_due_date, paid_at, payment_method, is_split_payment")
        .eq("id", orderId)
        .maybeSingle();
      if (fetchError) throw fetchError;

      if (!order) throw new Error("Pedido não encontrado.");
      if (order.status === "cancelado") throw new Error("Pedido cancelado não pode ser recebido.");
      if (!order.payment_due_date) throw new Error("Este pedido não é a prazo. Defina o vencimento antes de dar baixa.");
      if (order.paid_at) throw new Error("Este pedido já foi recebido.");
      if (order.total_amount == null || Number(order.total_amount) <= 0) {
        throw new Error("Preencha o valor total do pedido antes de dar baixa.");
      }

      const updateFields: Record<string, unknown> = {
        paid_at: paidAt,
        paid_by: admin.username,
        updated_at: new Date().toISOString(),
        updated_by: admin.username,
      };

      // A baixa registra uma única forma de pagamento. Se o pedido estava
      // dividido, o split sai junto — senão o relatório de caixa continuaria
      // somando as duas parcelas antigas além do valor recebido agora.
      const method = payload?.paymentMethod as string | undefined;
      if (method) {
        if (!PAYMENT_METHODS.includes(method)) throw new Error("Forma de pagamento inválida.");
        Object.assign(updateFields, {
          payment_method: method,
          payment_method_2: null,
          payment_amount_1: null,
          payment_amount_2: null,
          change_for_2: null,
          is_split_payment: false,
        });
        if (method !== "pix") {
          updateFields.pix_paid = false;
          updateFields.pix_paid_at = null;
        }
      }

      const { error } = await adminClient.from("orders").update(updateFields).eq("id", orderId);
      if (error) throw error;

      return json({ data: { ok: true, paid_at: paidAt } });
    }

    if (action === "receivables.undoPaid") {
      const orderId = payload?.orderId as string;
      if (!orderId) throw new Error("Pedido inválido.");

      const { error } = await adminClient
        .from("orders")
        .update({
          paid_at: null,
          paid_by: null,
          updated_at: new Date().toISOString(),
          updated_by: admin.username,
        })
        .eq("id", orderId);
      if (error) throw error;

      return json({ data: { ok: true } });
    }

    if (action === "customers.list") {
      // A lista ia até 500 clientes e o PostgREST corta cada resposta em 1000.
      // Com a cartela da loja nova passa disso, então busca em páginas.
      // Clientes específicos: o painel atualiza só quem acabou de salvar.
      let ids: string[] | null = Array.isArray(payload?.ids)
        ? (payload.ids as unknown[]).filter((v): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v)).slice(0, 100)
        : null;
      // Só quem mudou desde o último carregamento (ao voltar para a aba):
      // cadastro alterado ou endereço novo, que é o que um pedido grava.
      const changedSince = typeof payload?.changedSince === "string" && !Number.isNaN(Date.parse(payload.changedSince))
        ? new Date(payload.changedSince).toISOString()
        : null;
      if (!ids && changedSince) {
        const [byCustomer, byAddress] = await Promise.all([
          adminClient.from("customers").select("id").gte("updated_at", changedSince).limit(200),
          adminClient.from("addresses").select("customer_id").gte("created_at", changedSince).not("customer_id", "is", null).limit(200),
        ]);
        if (byCustomer.error) throw byCustomer.error;
        if (byAddress.error) throw byAddress.error;
        const changed = [...new Set([
          ...(byCustomer.data ?? []).map((r: any) => r.id),
          ...(byAddress.data ?? []).map((r: any) => r.customer_id),
        ])];
        if (!changed.length) return json({ data: [] });
        // Muita coisa mudou: manda a lista inteira, o painel substitui.
        if (changed.length <= 100) ids = changed;
      }

      const all: any[] = [];
      for (let from = 0; from < 10000; from += 1000) {
        let query = adminClient
          .from("customers")
          .select("*, addresses(id, street, number, neighborhood, city, state, complement, zip, ibge_code, reference, is_primary)");
        if (ids) query = query.in("id", ids.length ? ids : ["00000000-0000-0000-0000-000000000000"]);
        const { data, error } = await query
          .order("created_at", { ascending: false })
          // Mais recente primeiro: a tela usa o primeiro principal da lista,
          // o mesmo que customers.save atualiza.
          .order("created_at", { referencedTable: "addresses", ascending: false })
          .range(from, from + 999);
        if (error) throw error;
        all.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      // Cada pedido grava de novo o endereço do cliente (3 mil linhas para mil
      // endereços diferentes). Vai uma cópia de cada, a mais recente; o
      // principal que a tela mostra continua o mesmo.
      for (const c of all) {
        if (!Array.isArray(c.addresses) || c.addresses.length < 2) continue;
        const seen = new Set<string>();
        c.addresses = c.addresses.filter((a: any) => {
          const key = [a.street, a.number, a.neighborhood, a.city, a.state, a.complement, a.zip, a.ibge_code, a.reference, a.is_primary]
            .map((v) => String(v ?? "").trim().toLowerCase()).join("|");
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
      return json({ data: all });
    }

    if (action === "customers.orders") {
      const customerId = payload?.customerId as string;
      const { data, error } = await adminClient
        .from("orders")
        .select("id, status, created_at, channel, order_items(qty, products(name))")
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return json({ data });
    }

    if (action === "customers.save") {
      const name = ((payload?.name as string) || "").trim() || "Sem nome";
      const phone = normalizePhone(payload?.phone || "");
      const pType = (payload?.type || "PF") as "PF" | "PJ";
      const fiscal = customerFiscalFields(payload ?? {}, pType);

      let data: any;
      if (payload?.id) {
        const { data: updated, error } = await adminClient
          .from("customers")
          .update({
            name,
            phone: phone || null,
            type: pType,
            cnpj: pType === "PJ" ? payload.cnpj || null : null,
            email: payload.email || null,
            ...fiscal,
          })
          .eq("id", payload.id)
          .select("*")
          .single();
        if (error) throw error;
        data = updated;
      } else if (phone) {
        data = await upsertCustomerByPhone({
          name,
          phone,
          type: pType,
          cnpj: payload?.cnpj,
          email: payload?.email,
        }, fiscal);
      } else {
        const { data: inserted, error } = await adminClient
          .from("customers")
          .insert({
            name,
            phone: null,
            type: pType,
            cnpj: pType === "PJ" ? payload?.cnpj || null : null,
            email: payload?.email || null,
            ...fiscal,
          })
          .select("*")
          .single();
        if (error) throw error;
        data = inserted;
      }

      // Handle address if provided
      const addr = payload?.address;
      if (addr && addr.street && addr.number && addr.neighborhood) {
        // Pedido antigo deixou vários endereços marcados como principal no mesmo
        // cliente. Com maybeSingle a busca dava erro calado e cada "Salvar"
        // criava mais um endereço, sem mexer no que aparece na tela.
        const { data: primaries, error: primErr } = await adminClient
          .from("addresses")
          .select("id")
          .eq("customer_id", data.id)
          .eq("is_primary", true)
          .order("created_at", { ascending: false })
          .limit(1);
        if (primErr) throw primErr;
        const existingAddr = primaries?.[0];

        if (existingAddr) {
          const { error: updErr } = await adminClient.from("addresses").update({
            street: addr.street,
            number: addr.number,
            neighborhood: addr.neighborhood,
            city: addr.city || "Santo André",
            state: addr.state || "SP",
            complement: addr.complement || null,
            zip: addr.zip || null,
            ibge_code: digitsOrNull(addr.ibge_code),
            reference: addr.reference || null,
          }).eq("id", existingAddr.id);
          if (updErr) throw updErr;
        } else {
          const { error: insErr } = await adminClient.from("addresses").insert({
            customer_id: data.id,
            street: addr.street,
            number: addr.number,
            neighborhood: addr.neighborhood,
            city: addr.city || "Santo André",
            state: addr.state || "SP",
            complement: addr.complement || null,
            zip: addr.zip || null,
            ibge_code: digitsOrNull(addr.ibge_code),
            reference: addr.reference || null,
            is_primary: true,
          });
          if (insErr) throw insErr;
        }
      }

      return json({ data });
    }

    if (action === "customers.search") {
      const q = ((payload?.query as string) || "").trim();
      if (q.length < 2) return json({ data: [] });

      const normalized = normalizeSearch(q);

      const { data: byNamePhone, error: e1 } = await adminClient
        .from("customers")
        .select("id, name, legal_name, notes, price_model, phone, type, cnpj, cpf, ie, ie_indicator, email, created_at, addresses(id, street, number, neighborhood, city, state, complement, zip, ibge_code, reference, is_primary)")
        .or(`name.ilike.%${q}%,phone.ilike.%${q}%`)
        .order("name")
        .order("created_at", { referencedTable: "addresses", ascending: false })
        .limit(15);
      if (e1) throw e1;

      const { data: addrMatches, error: e2 } = await adminClient
        .from("addresses")
        .select("customer_id")
        .ilike("street", `%${q}%`)
        .limit(20);
      if (e2) throw e2;

      const streetCustomerIds = (addrMatches || [])
        .map((a: any) => a.customer_id)
        .filter((id: string) => id && !(byNamePhone || []).some((c: any) => c.id === id));

      let byStreet: any[] = [];
      if (streetCustomerIds.length > 0) {
        const { data: streetCustomers, error: e3 } = await adminClient
          .from("customers")
          .select("id, name, legal_name, notes, price_model, phone, type, cnpj, cpf, ie, ie_indicator, email, created_at, addresses(id, street, number, neighborhood, city, state, complement, zip, ibge_code, reference, is_primary)")
          .in("id", streetCustomerIds)
          .order("name")
          .order("created_at", { referencedTable: "addresses", ascending: false })
          .limit(10);
        if (e3) throw e3;
        byStreet = streetCustomers || [];
      }

      const allResults = [...(byNamePhone || []), ...byStreet];
      const fuzzyFiltered = allResults.filter((c: any) => {
        const nName = normalizeSearch(c.name || "");
        const nPhone = normalizeSearch(c.phone || "");
        if (nName.includes(normalized) || nPhone.includes(normalized)) return true;
        if (c.addresses?.some((a: any) => normalizeSearch(a.street || "").includes(normalized))) return true;
        return true;
      });

      return json({ data: fuzzyFiltered.slice(0, 15) });
    }

    if (action === "categories.list") {
      const { data, error } = await adminClient
        .from("product_categories")
        .select("*")
        .order("sort_order");
      if (error) throw error;
      return json({ data });
    }

    if (action === "products.list") {
      const [{ data: products, error: prodError }, { data: tiers, error: tierError }, { data: categories, error: catError }] = await Promise.all([
        adminClient.from("products").select("*").order("created_at"),
        adminClient.from("wholesale_price_tiers").select("*").order("min_qty"),
        adminClient.from("product_categories").select("*").order("sort_order"),
      ]);
      if (prodError) throw prodError;
      if (tierError) throw tierError;
      if (catError) throw catError;
      return json({ data: { products, tiers, categories } });
    }

    if (action === "products.save") {
      const product = payload?.product;
      const tiers = (payload?.tiers || []) as { min_qty: number; price_text: string }[];
      if (!product?.name) throw new Error("Nome do produto é obrigatório.");

      const productData: any = {
        name: product.name,
        description: product.description || null,
        type: product.type,
        icon: product.icon || null,
        active: product.active,
        price_text: product.price_text || null,
        track_stock: !!product.track_stock,
        min_stock_qty: product.min_stock_qty || 0,
        category_id: product.category_id || null,
        show_in_quick_order: !!product.show_in_quick_order,
        image_url: product.image_url || null,
      };

      // Preço e dados fiscais só entram quando vêm no payload: a segunda
      // chamada do upload de imagem não manda esses campos e não pode apagá-los.
      if ("price" in product) productData.price = toUnitPrice(product.price);
      // Um preço por modelo. A coluna price (site e pedidos antigos) acompanha
      // o preço de entrega.
      const modelPrices = ["price_porta", "price_entrega", "price_shopping", "price_empresa"];
      if (modelPrices.some((k) => k in product)) {
        for (const k of modelPrices) productData[k] = toUnitPrice(product[k]);
        productData.price = productData.price_entrega;
      }
      for (const key of ["ncm", "cest", "cfop", "cst_csosn", "pis_cofins_cst"]) {
        if (key in product) productData[key] = digitsOrNull(product[key]);
      }
      const badCfop = cfopProblem(productData.cfop as string | null | undefined);
      if (badCfop) throw new Error(`Produto não salvo: ${badCfop}`);
      if ("origem" in product) {
        const origem = Number(product.origem);
        productData.origem = Number.isInteger(origem) && origem >= 0 && origem <= 8 ? origem : 0;
      }
      if ("tax_group" in product) productData.tax_group = String(product.tax_group || "").trim().slice(0, 40) || null;
      // Produto de atacado que baixa o estoque do produto de varejo. Um nível só:
      // o produto base não pode, ele mesmo, baixar de outro.
      if ("stock_product_id" in product) {
        const baseId = product.stock_product_id ? String(product.stock_product_id) : null;
        if (baseId) {
          if (baseId === product.id) throw new Error("O produto não pode baixar o estoque dele mesmo.");
          const { data: base, error: baseErr } = await adminClient
            .from("products").select("id, name, stock_product_id").eq("id", baseId).maybeSingle();
          if (baseErr) throw baseErr;
          if (!base) throw new Error("Produto do estoque não encontrado.");
          if (base.stock_product_id) throw new Error(`${base.name} já baixa o estoque de outro produto. Escolha o produto de varejo.`);
          if (product.id) {
            const { count, error: depErr } = await adminClient
              .from("products").select("id", { count: "exact", head: true }).eq("stock_product_id", product.id);
            if (depErr) throw depErr;
            if (count) throw new Error("Outros produtos baixam o estoque deste. Ele não pode baixar de outro.");
          }
        }
        productData.stock_product_id = baseId;
      }
      if ("unidade" in product) {
        productData.unidade = String(product.unidade || "").trim().toUpperCase().slice(0, 6) || "UN";
      }

      let productId = product.id as string | undefined;
      if (productId) {
        const { error } = await adminClient.from("products").update(productData).eq("id", productId);
        if (error) throw error;
      } else {
        const { data, error } = await adminClient
          .from("products")
          .insert({ ...productData, stock_qty: product.stock_qty || 0 })
          .select("id")
          .single();
        if (error) throw error;
        productId = data.id;
      }

      if (product.type === "atacado" || product.type === "ambos") {
        const { error: deleteErr } = await adminClient.from("wholesale_price_tiers").delete().eq("product_id", productId);
        if (deleteErr) throw deleteErr;

        const validTiers = tiers.filter((t) => Number(t.min_qty) > 0);
        if (validTiers.length > 0) {
          const { error: tierErr } = await adminClient.from("wholesale_price_tiers").insert(
            validTiers.map((t) => ({ product_id: productId, min_qty: t.min_qty, price_text: t.price_text || "Consulte" })),
          );
          if (tierErr) throw tierErr;
        }
      }

      return json({ ok: true });
    }

    if (action === "products.delete") {
      const id = payload?.id as string;
      if (!id) throw new Error("Produto inválido.");
      const { error } = await adminClient.from("products").delete().eq("id", id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "stock.adjust") {
      const { error } = await adminClient.rpc("adjust_stock", {
        p_product_id: payload?.product_id,
        p_qty: payload?.qty,
        p_type: payload?.type,
        p_reason: payload?.reason || null,
        p_created_by: admin.username,
      });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "reports.summary") {
      if (admin.role !== "admin_owner") {
        return json({ error: "Acesso negado. Apenas o proprietário pode acessar relatórios." }, 403);
      }
      const dateStart = payload?.dateStart as string;
      const dateEnd = payload?.dateEnd as string;
      if (!dateStart || !dateEnd) throw new Error("Período inválido.");

      const [summaryRes, revenueRes, productsRes] = await Promise.all([
        adminClient.rpc("get_orders_summary", { date_start: dateStart, date_end: dateEnd }),
        adminClient.rpc("get_revenue_by_payment_method", { date_start: dateStart, date_end: dateEnd }),
        adminClient.rpc("get_sales_by_product", { date_start: dateStart, date_end: dateEnd }),
      ]);

      if (summaryRes.error) throw summaryRes.error;
      if (revenueRes.error) throw revenueRes.error;
      if (productsRes.error) throw productsRes.error;

      const summary = (summaryRes.data && summaryRes.data[0]) || { total_orders: 0, delivered: 0, cancelled: 0, total_items: 0 };

      return json({
        data: {
          summary: {
            total_orders: Number(summary.total_orders ?? 0),
            delivered: Number(summary.delivered ?? 0),
            cancelled: Number(summary.cancelled ?? 0),
            total_items: Number(summary.total_items ?? 0),
          },
          revenue: (revenueRes.data || []).map((r: any) => ({
            payment_method: r.payment_method,
            total: Number(r.total ?? 0),
            order_count: Number(r.order_count ?? 0),
          })),
          products: (productsRes.data || []).map((p: any) => ({
            product_name: p.product_name,
            qty: Number(p.qty ?? 0),
          })),
        },
      });
    }

    if (action === "reports.cash") {
      if (admin.role !== "admin_owner") {
        return json({ error: "Acesso negado. Apenas o proprietário pode acessar relatórios." }, 403);
      }

      const dateStart = payload?.dateStart as string;
      const dateEnd = payload?.dateEnd as string;
      if (!isValidDate(dateStart) || !isValidDate(dateEnd)) throw new Error("Período inválido.");

      const search = sanitizeSearch(payload?.search);
      const page = Math.max(0, Number(payload?.page ?? 0) | 0);
      const pageSize = Math.min(200, Math.max(1, Number(payload?.pageSize ?? 50) | 0));

      const [methodsRes, entriesRes] = await Promise.all([
        adminClient.rpc("get_cash_by_payment_method", { date_start: dateStart, date_end: dateEnd }),
        adminClient.rpc("get_cash_entries", {
          date_start: dateStart,
          date_end: dateEnd,
          search: search || null,
          row_limit: pageSize,
          row_offset: page * pageSize,
        }),
      ]);

      if (methodsRes.error) throw methodsRes.error;
      if (entriesRes.error) throw entriesRes.error;

      const entries = (entriesRes.data || []) as any[];

      return json({
        data: {
          byMethod: ((methodsRes.data || []) as any[]).map((r) => ({
            payment_method: r.payment_method,
            a_prazo: !!r.a_prazo,
            total: Number(r.total ?? 0),
            order_count: Number(r.order_count ?? 0),
          })),
          entries: entries.map((r) => ({
            order_id: r.order_id,
            cash_date: r.cash_date,
            customer_name: r.customer_name,
            customer_phone: r.customer_phone,
            payment_method: r.payment_method,
            payment_method_2: r.payment_method_2,
            is_split: !!r.is_split,
            total_amount: Number(r.total_amount ?? 0),
            a_prazo: !!r.a_prazo,
            due_date: r.due_date,
          })),
          total: Number(entries[0]?.total_count ?? 0),
          page,
          pageSize,
        },
      });
    }

    if (action === "reports.orders") {
      if (admin.role !== "admin_owner") {
        return json({ error: "Acesso negado. Apenas o proprietário pode acessar relatórios." }, 403);
      }

      const dateStart = payload?.dateStart as string | undefined;
      const dateEnd = payload?.dateEnd as string | undefined;

      // Paginate internally to bypass the 1000-row cap
      const BATCH = 1000;
      const HARD_CAP = 50000; // safety cap
      const all: any[] = [];
      let from = 0;
      while (from < HARD_CAP) {
        let q = adminClient
          .from("orders")
          .select(`
            id, channel, status, delivery_date, delivery_time, created_at, fulfillment_type, payment_method, payment_method_2, payment_amount_1, payment_amount_2, change_for_2, is_split_payment, total_amount, change_for, rider_id, pix_paid, pix_paid_at, em_rota_at, notes, updated_at, updated_by, scheduled_date, scheduled_time, reminder_enabled, reminder_dismissed, payment_due_date, paid_at, paid_by,
            customers(id, name, phone, cnpj, type),
            addresses(street, number, neighborhood, city, complement, reference),
            order_items(qty, product_id, products(name))
          `)
          .order("created_at", { ascending: false })
          .range(from, from + BATCH - 1);

        if (dateStart) q = q.gte("created_at", `${dateStart}T00:00:00${SAO_PAULO_OFFSET}`);
        if (dateEnd) q = q.lte("created_at", `${dateEnd}T23:59:59.999${SAO_PAULO_OFFSET}`);

        const { data, error } = await q;
        if (error) throw error;
        if (!data || data.length === 0) break;
        all.push(...data);
        if (data.length < BATCH) break;
        from += BATCH;
      }

      // Enrich with rider name
      const riderIds = [...new Set(all.map((o: any) => o.rider_id).filter(Boolean))];
      let ridersMap: Record<string, string> = {};
      if (riderIds.length > 0) {
        const { data: ridersData } = await adminClient.from("delivery_riders").select("id, name").in("id", riderIds);
        (ridersData || []).forEach((r: any) => { ridersMap[r.id] = r.name; });
      }
      const enriched = all.map((o: any) => ({ ...o, rider_name: o.rider_id ? ridersMap[o.rider_id] || "—" : undefined }));
      return json({ data: enriched });
    }

    if (action === "orders.update") {
      const orderId = payload?.orderId as string;
      if (!orderId) throw new Error("Pedido inválido.");

      const orderData = payload?.order || {};
      const items = payload?.items as { product_id: string; qty: number; unit_price?: number | null }[] | undefined;
      const address = payload?.address;
      const itemPrices = (items ?? []).map((i) => toUnitPrice(i.unit_price));

      // Update order fields
      const updateFields: any = { updated_at: new Date().toISOString(), updated_by: admin.username };
      const allowedFields = ["status", "notes", "delivery_date", "delivery_time", "fulfillment_type", "payment_method", "payment_method_2", "payment_amount_1", "payment_amount_2", "is_split_payment", "total_amount", "change_for", "change_for_2", "rider_id", "scheduled_date", "scheduled_time", "reminder_enabled", "reminder_dismissed", "payment_due_date", "price_model"];
      for (const key of allowedFields) {
        if (key in orderData) updateFields[key] = orderData[key];
      }

      if ("price_model" in updateFields) updateFields.price_model = priceModelOrNull(updateFields.price_model);

      if ("payment_due_date" in updateFields) {
        const due = updateFields.payment_due_date;
        if (!due) updateFields.payment_due_date = null;
        else if (!isValidDate(due)) throw new Error("Data de vencimento inválida.");
      }

      // O formulário de edição manda o bloco de pagamento inteiro (com
      // is_split_payment). Normaliza tudo junto para não deixar sobra de um
      // pagamento dividido anterior.
      if ("is_split_payment" in orderData) {
        const payment = normalizePaymentUpdate(orderData);
        Object.assign(updateFields, payment, pixResetFields(payment));
      } else if (orderData.payment_method && !PAYMENT_METHODS.includes(String(orderData.payment_method))) {
        throw new Error("Forma de pagamento inválida.");
      }

      // Estoque: confere antes de gravar qualquer coisa, para a edição não ficar
      // pela metade quando faltar produto.
      const newStatus = typeof orderData.status === "string" ? orderData.status : null;
      const hasItems = !!items && items.length > 0;
      if (newStatus || hasItems) {
        const { error: stockErr } = await adminClient.rpc("check_order_stock", {
          p_order_id: orderId,
          p_new_status: newStatus,
          p_new_items: hasItems ? items!.map((i) => ({ product_id: i.product_id, qty: i.qty })) : null,
        });
        if (stockErr) throw dbError(stockErr);
      }

      // Update items: DELETE + INSERT. Item sem preço informado mantém o preço
      // que já tinha neste pedido, para a edição não trocar pelo preço de hoje.
      // Os itens vão antes do status: a baixa do gatilho, quando o pedido vira
      // em rota ou entregue, já usa os itens novos.
      if (items && items.length > 0) {
        const { data: currentItems, error: curErr } = await adminClient
          .from("order_items")
          .select("product_id, unit_price, qty")
          .eq("order_id", orderId);
        if (curErr) throw curErr;
        const previousPrice = new Map<string, number | null>(
          (currentItems ?? []).map((i: { product_id: string; unit_price: number | null }) => [i.product_id, i.unit_price]),
        );

        const { error: delErr } = await adminClient.from("order_items").delete().eq("order_id", orderId);
        if (delErr) throw delErr;
        const { error: insErr } = await adminClient.from("order_items").insert(
          items.map((i, idx) => ({
            order_id: orderId,
            product_id: i.product_id,
            qty: i.qty,
            unit_price: itemPrices[idx] ?? previousPrice.get(i.product_id) ?? null,
          }))
        );
        if (insErr) throw insErr;

        // Pedido já baixado: sai ou volta só a diferença entre os itens.
        const { error: moveErr } = await adminClient.rpc("apply_order_items_stock", {
          p_order_id: orderId,
          p_old_items: (currentItems ?? []).map((i: { product_id: string; qty: number }) => ({ product_id: i.product_id, qty: i.qty })),
          p_by: admin.username,
        });
        if (moveErr) throw dbError(moveErr);
      }

      // Mudança de status baixa ou devolve o estoque pelo gatilho do banco.
      const { error: updateErr } = await adminClient.from("orders").update(updateFields).eq("id", orderId);
      if (updateErr) throw dbError(updateErr);

      // Update / create address conforme o tipo de atendimento
      const fulfillmentType = orderData.fulfillment_type;

      if (fulfillmentType === "pickup") {
        // Virou Retirada: desvincula o endereço do pedido (não apaga o registro,
        // que pode estar ligado a um cliente cadastrado)
        const { error: unlinkErr } = await adminClient
          .from("orders")
          .update({ address_id: null })
          .eq("id", orderId);
        if (unlinkErr) throw unlinkErr;
      } else if (address && address.street && address.number) {
        // Entrega com endereço válido preenchido
        const { data: order } = await adminClient
          .from("orders")
          .select("address_id, customer_id")
          .eq("id", orderId)
          .single();

        if (order?.address_id) {
          // Pedido já possuía endereço: atualiza o registro existente
          const { error: addrErr } = await adminClient.from("addresses").update({
            street: address.street,
            number: address.number,
            neighborhood: address.neighborhood || "—",
            city: address.city || "Santo André",
            complement: address.complement || null,
            reference: address.reference || null,
            ...("zip" in address ? { zip: digitsOrNull(address.zip), ibge_code: digitsOrNull(address.ibge_code) } : {}),
          }).eq("id", order.address_id);
          if (addrErr) throw addrErr;
        } else {
          // Pedido não possuía endereço (era Retirada): cria um novo e vincula ao pedido
          const { data: newAddress, error: insertErr } = await adminClient
            .from("addresses")
            .insert({
              customer_id: order?.customer_id ?? null,
              street: address.street,
              number: address.number,
              neighborhood: address.neighborhood || "—",
              city: address.city || "Santo André",
              state: "SP",
              complement: address.complement || null,
              reference: address.reference || null,
              zip: digitsOrNull(address.zip),
              ibge_code: digitsOrNull(address.ibge_code),
            })
            .select("id")
            .single();
          if (insertErr) throw insertErr;

          const { error: linkErr } = await adminClient
            .from("orders")
            .update({ address_id: newAddress.id })
            .eq("id", orderId);
          if (linkErr) throw linkErr;
        }
      }

      return json({ ok: true });
    }

    if (action === "customers.delete") {
      const customerId = payload?.customerId as string;
      if (!customerId) throw new Error("ID do cliente é obrigatório.");

      // Check for linked orders
      const { count, error: countErr } = await adminClient
        .from("orders")
        .select("id", { count: "exact", head: true })
        .eq("customer_id", customerId);
      if (countErr) throw countErr;

      if ((count ?? 0) > 0) {
        return json({ error: "Este cliente possui pedidos registrados e não pode ser excluído. Remova os pedidos primeiro." }, 400);
      }

      const { count: groupCount, error: groupErr } = await adminClient
        .from("invoice_groups")
        .select("id", { count: "exact", head: true })
        .eq("customer_id", customerId);
      if (groupErr) throw groupErr;
      if ((groupCount ?? 0) > 0) {
        return json({ error: "Este cliente é destinatário de uma nota agrupada e não pode ser excluído." }, 400);
      }

      // Delete addresses first
      const { error: addrErr } = await adminClient
        .from("addresses")
        .delete()
        .eq("customer_id", customerId);
      if (addrErr) throw addrErr;

      // Delete customer
      const { error: custErr } = await adminClient
        .from("customers")
        .delete()
        .eq("id", customerId);
      if (custErr) throw custErr;

      return json({ ok: true });
    }

    if (action === "customers.checkDuplicate") {
      const street = ((payload?.street as string) || "").trim();
      const number = ((payload?.number as string) || "").trim();
      const complement = ((payload?.complement as string) || "").trim();
      const excludeCustomerId = payload?.excludeCustomerId as string | undefined;

      if (!street || !number) return json({ data: null });

      // Normalize complement for comparison
      const normalizeComp = (val: string | null | undefined): string =>
        (val ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

      const normalizedComplement = normalizeComp(complement);

      // Fetch all addresses with same street+number, then filter by complement in code
      let query = adminClient
        .from("addresses")
        .select("id, customer_id, complement, customers(name)")
        .ilike("street", street)
        .eq("number", number)
        .limit(50);

      if (excludeCustomerId) {
        query = query.neq("customer_id", excludeCustomerId);
      }

      const { data, error } = await query;
      if (error) throw error;

      // Find match where complement also matches (both empty = match)
      const match = (data ?? []).find((row: { complement: string | null }) =>
        normalizeComp(row.complement) === normalizedComplement
      );

      return json({ data: match || null });
    }

    // ---- Importação de clientes por planilha ----
    // Recebe um lote de linhas já mapeadas no navegador. Quem tem CPF/CNPJ é
    // achado só pelo documento. Sem documento, telefone só identifica se o nome
    // também bate: no Disk, lojas diferentes dividem o telefone do gerente.
    // Sem documento e sem telefone, vale o nome exato. Cliente achado só ganha
    // o que está vazio no cadastro. dryRun devolve o que aconteceria sem gravar.
    if (action === "customers.import") {
      const dryRun = payload?.dryRun === true;
      const rows = (payload?.rows || []) as ImportRow[];
      if (!Array.isArray(rows)) throw new Error("Linhas inválidas.");
      if (rows.length > 200) throw new Error("Envie no máximo 200 linhas por vez.");

      const clean = rows.map(normalizeImportRow);
      const phones = [...new Set(clean.map((r) => r.phone).filter(Boolean))] as string[];
      const cpfs = [...new Set(clean.map((r) => r.cpf).filter(Boolean))] as string[];
      const cnpjDigits = [...new Set(clean.map((r) => r.cnpj).filter(Boolean))] as string[];
      const bareNames = [...new Set(clean.filter((r) => !r.cpf && !r.cnpj && !r.phone && r.name).map((r) => r.name))];

      type Existing = {
        id: string; name: string; legal_name: string | null; notes: string | null; phone: string | null;
        type: "PF" | "PJ"; cpf: string | null; cnpj: string | null; ie: string | null; ie_indicator: number | null;
        email: string | null; addresses: { id: string; street: string; number: string; zip: string | null }[];
      };
      const columns = "id, name, legal_name, notes, phone, type, cpf, cnpj, ie, ie_indicator, email, addresses(id, street, number, zip)";

      // O cadastro guarda CNPJ com máscara (é o que o painel manda), mas
      // pode haver registro só com dígitos. Busca pelas duas formas.
      const filters: string[] = [];
      if (phones.length) filters.push(`phone.in.(${phones.join(",")})`);
      if (cpfs.length) filters.push(`cpf.in.(${cpfs.join(",")})`);
      if (cnpjDigits.length) {
        const forms = cnpjDigits.flatMap((d) => [d, formatCnpj(d)]).map((c) => `"${c}"`);
        filters.push(`cnpj.in.(${forms.join(",")})`);
      }
      const existing: Existing[] = [];
      if (filters.length) {
        const { data, error } = await adminClient.from("customers").select(columns).or(filters.join(","));
        if (error) throw error;
        existing.push(...((data ?? []) as Existing[]));
      }
      if (bareNames.length) {
        const { data, error } = await adminClient.from("customers").select(columns).in("name", bareNames);
        if (error) throw error;
        for (const c of (data ?? []) as Existing[]) if (!existing.some((e) => e.id === c.id)) existing.push(c);
      }

      const byCpf = new Map(existing.filter((c) => c.cpf).map((c) => [c.cpf as string, c]));
      const byCnpj = new Map(existing.filter((c) => c.cnpj).map((c) => [String(c.cnpj).replace(/\D/g, ""), c]));
      const sameName = (a: string, b: string) => {
        const x = normalizeSearch(a);
        const y = normalizeSearch(b);
        return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
      };
      const claimed = new Set<string>();
      const findMatch = (r: ReturnType<typeof normalizeImportRow>) => {
        const byDoc = (r.cpf && byCpf.get(r.cpf)) || (r.cnpj && byCnpj.get(r.cnpj)) || null;
        if (byDoc) return byDoc;
        // Sem documento igual, só aproveita cadastro que também não tem documento.
        const free = (c: Existing) => !claimed.has(c.id) && !c.cpf && !c.cnpj;
        if (r.phone) return existing.find((c) => free(c) && c.phone === r.phone && sameName(c.name, r.name)) ?? null;
        if (!r.cpf && !r.cnpj) return existing.find((c) => free(c) && !c.phone && normalizeSearch(c.name) === normalizeSearch(r.name)) ?? null;
        return null;
      };

      const sameStreet = (a: string, b: string) => normalizeSearch(a) === normalizeSearch(b);
      const results: ImportResult[] = [];
      const newCustomers: Record<string, unknown>[] = [];
      const newAddresses: Record<string, unknown>[] = [];
      const updates: { id: string; patch: Record<string, unknown> }[] = [];
      const zipUpdates: { id: string; zip: string }[] = [];

      clean.forEach((r, i) => {
        if (!r.name) {
          results.push({ index: i, action: "skip", reason: "Linha sem nome." });
          return;
        }
        const match = findMatch(r);
        if (match) claimed.add(match.id);
        const isPJ = !!r.cnpj || (!r.cpf && r.type === "PJ");
        const addressRow = (customerId: string, isPrimary: boolean) => ({
          customer_id: customerId,
          street: r.address!.street,
          number: r.address!.number,
          neighborhood: r.address!.neighborhood || "—",
          city: r.address!.city || "Santo André",
          state: r.address!.state || "SP",
          complement: r.address!.complement,
          zip: r.address!.zip,
          reference: r.address!.reference,
          is_primary: isPrimary,
        });

        if (!match) {
          const id = crypto.randomUUID();
          newCustomers.push({
            id,
            name: r.name,
            legal_name: r.legalName,
            notes: r.notes,
            phone: r.phone,
            type: isPJ ? "PJ" : "PF",
            cpf: isPJ ? null : r.cpf,
            cnpj: r.cnpj ? formatCnpj(r.cnpj) : null,
            ie: isPJ ? r.ie : null,
            ie_indicator: isPJ ? r.ieIndicator : null,
            email: r.email,
          });
          if (r.address) newAddresses.push(addressRow(id, true));
          results.push({ index: i, action: "insert", name: r.name, address: r.address ? "nova" : "sem" });
          return;
        }

        // Cliente já existe: completa só o que está vazio.
        const patch: Record<string, unknown> = {};
        if ((!match.name || match.name === "Sem nome") && r.name) patch.name = r.name;
        if (!match.legal_name && r.legalName) patch.legal_name = r.legalName;
        if (!match.notes && r.notes) patch.notes = r.notes;
        if (!match.phone && r.phone) patch.phone = r.phone;
        if (!match.email && r.email) patch.email = r.email;
        if (r.cnpj && !match.cnpj && !match.cpf) {
          patch.cnpj = formatCnpj(r.cnpj);
          patch.type = "PJ";
        }
        if (r.cpf && !match.cpf && !match.cnpj && match.type === "PF") patch.cpf = r.cpf;
        const pj = match.type === "PJ" || patch.type === "PJ";
        if (pj && r.ie && !match.ie) patch.ie = r.ie;
        if (pj && r.ieIndicator && !match.ie_indicator) patch.ie_indicator = r.ieIndicator;
        if (Object.keys(patch).length) updates.push({ id: match.id, patch });

        let address: ImportResult["address"] = "sem";
        if (r.address) {
          const same = match.addresses.find((a) => sameStreet(a.street, r.address!.street) && a.number.trim() === r.address!.number);
          if (same) {
            address = "existente";
            if (!same.zip && r.address.zip) zipUpdates.push({ id: same.id, zip: r.address.zip });
          } else {
            address = match.addresses.length ? "adicional" : "nova";
            newAddresses.push(addressRow(match.id, match.addresses.length === 0));
          }
        }

        const changed = Object.keys(patch).length > 0 || address === "nova" || address === "adicional";
        results.push({
          index: i,
          action: changed ? "update" : "skip",
          name: match.name,
          address,
          reason: changed ? undefined : "Já cadastrado, sem dado novo.",
        });
      });

      if (!dryRun) {
        if (newCustomers.length) {
          const { error } = await adminClient.from("customers").insert(newCustomers);
          if (error) throw error;
        }
        for (const u of updates) {
          const { error } = await adminClient.from("customers").update(u.patch).eq("id", u.id);
          if (error) throw error;
        }
        if (newAddresses.length) {
          const { error } = await adminClient.from("addresses").insert(newAddresses);
          if (error) throw error;
        }
        for (const z of zipUpdates) {
          const { error } = await adminClient.from("addresses").update({ zip: z.zip }).eq("id", z.id);
          if (error) throw error;
        }
      }

      return json({ data: { results } });
    }

    // ---- Nota fiscal ----
    if (action === "invoices.check") {
      const { input, groupId, blocked } = await loadInvoiceTarget(payload);
      if (blocked) {
        return json({ data: { problems: [blocked], environment: NFE_AMBIENTE, fixes: { prices: [], products: [], customer: null, address: null } } });
      }
      const fixes = nfeFixes(input);
      // Preço que falta em nota agrupada se completa no pedido, não aqui.
      if (groupId) fixes.prices = [];
      return json({ data: { problems: checkNfe(input), environment: NFE_AMBIENTE, fixes } });
    }

    // "Completar agora": grava só os dados fiscais que faltavam para a nota,
    // sem mexer no resto do cadastro do produto, do cliente ou do endereço.
    if (action === "invoices.fixData") {
      // Preço do item neste pedido. Pedido sem total passa a ter a soma dos itens.
      const prices = (payload?.prices ?? []) as { product_id?: string; unit_price?: unknown }[];
      if (prices.length && payload?.orderId) {
        for (const pr of prices.slice(0, 50)) {
          const value = toUnitPrice(pr.unit_price);
          if (!pr.product_id || value === null || value <= 0) throw new Error("Informe o preço de cada item.");
          const { error } = await adminClient
            .from("order_items")
            .update({ unit_price: value })
            .eq("order_id", payload.orderId)
            .eq("product_id", pr.product_id);
          if (error) throw error;
        }
        const { data: ord, error: ordErr } = await adminClient
          .from("orders")
          .select("total_amount, order_items(qty, unit_price)")
          .eq("id", payload.orderId)
          .single();
        if (ordErr) throw ordErr;
        if (ord.total_amount == null) {
          const items = (ord.order_items ?? []) as { qty: number; unit_price: number | null }[];
          if (items.every((i) => i.unit_price != null)) {
            const sum = Math.round(items.reduce((s, i) => s + i.qty * Number(i.unit_price) * 100, 0)) / 100;
            await adminClient.from("orders").update({ total_amount: sum }).eq("id", payload.orderId);
          }
        }
      }

      const products = (payload?.products ?? []) as Record<string, unknown>[];
      for (const p of products.slice(0, 50)) {
        if (!p?.id) continue;
        const patch: Record<string, unknown> = {};
        for (const key of ["ncm", "cest", "cfop", "cst_csosn", "pis_cofins_cst"]) {
          if (key in p) patch[key] = digitsOrNull(p[key]);
        }
        const badCfop = cfopProblem(patch.cfop as string | null | undefined);
        if (badCfop) throw new Error(`Produto não salvo: ${badCfop}`);
        if ("origem" in p) {
          const origem = Number(p.origem);
          patch.origem = Number.isInteger(origem) && origem >= 0 && origem <= 8 ? origem : 0;
        }
        if (Object.keys(patch).length) {
          const { error } = await adminClient.from("products").update(patch).eq("id", p.id);
          if (error) throw error;
        }
      }

      const cust = payload?.customer as Record<string, unknown> | undefined;
      if (cust?.id) {
        const { data: current, error: curErr } = await adminClient.from("customers").select("type").eq("id", cust.id).single();
        if (curErr) throw curErr;
        const type = current.type as "PF" | "PJ";
        const patch: Record<string, unknown> = customerFiscalFields(cust, type);
        if (type === "PJ" && "cnpj" in cust) {
          const d = digitsOrNull(cust.cnpj);
          if (d && d.length !== 14) throw new Error("CNPJ incompleto.");
          patch.cnpj = d ? formatCnpj(d) : null;
        }
        if (Object.keys(patch).length) {
          const { error } = await adminClient.from("customers").update(patch).eq("id", cust.id);
          if (error) throw error;
        }
      }

      const addr = payload?.address as Record<string, unknown> | undefined;
      if (addr?.id && "zip" in addr) {
        const zip = digitsOrNull(addr.zip);
        if (zip && zip.length !== 8) throw new Error("CEP incompleto.");
        const cep = zip ? await lookupCep(zip) : null;
        if (zip && !cep) throw new Error("CEP não encontrado. Confira o número.");
        const { error } = await adminClient.from("addresses")
          .update(cep ? { zip, ibge_code: cep.ibge, city: cep.city, state: cep.uf } : { zip, ibge_code: null })
          .eq("id", addr.id);
        if (error) throw error;
      }
      if (addr?.id && "neighborhood" in addr) {
        const neighborhood = String(addr.neighborhood ?? "").trim().slice(0, 100);
        if (!hasNeighborhood(neighborhood)) throw new Error("Informe o bairro.");
        const { error } = await adminClient.from("addresses").update({ neighborhood }).eq("id", addr.id);
        if (error) throw error;
      }

      return json({ ok: true });
    }

    // Testa token, certificado e SEFAZ de uma vez, sem precisar de pedido.
    if (action === "invoices.sefazStatus") {
      const r = await brasilNfe<{
        CodStatusRespostaSefaz?: number; DsStatusRespostaSefaz?: string; DsTipoAmbiente?: string;
        DsEstadoEmitente?: string; erros?: { descricao?: string; correcao?: string }[];
      }>("ConsultarStatusSefaz", { ModeloDocumento: 55 });
      return json({
        data: {
          ok: r.CodStatusRespostaSefaz === 107,
          message: r.DsStatusRespostaSefaz
            ? `${r.CodStatusRespostaSefaz}: ${r.DsStatusRespostaSefaz}`
            : describeNfeError(r as Record<string, never>),
          environment: NFE_AMBIENTE,
          // A consulta de status não recebe ambiente e responde pelo de produção;
          // a emissão continua no ambiente de NFE_AMBIENTE. Mostra só a UF.
          detail: r.DsEstadoEmitente ?? "",
        },
      });
    }

    // Monta o DANFE com a tarja "sem valor fiscal" sem passar pela SEFAZ.
    // Serve para conferir a nota antes de emitir, e funciona sem certificado.
    if (action === "invoices.preview") {
      const { input, groupId, blocked } = await loadInvoiceTarget(payload);
      input.purchaseOrder = payload?.purchaseOrder ? String(payload.purchaseOrder) : null;
      input.notes = payload?.notes ? String(payload.notes) : null;
      const problems = blocked ? [blocked] : checkNfe(input);
      if (problems.length) return json({ data: { problems } });

      const resp = await brasilNfe<{ Status?: boolean; Base64File?: string; Error?: string; Avisos?: string[] }>(
        "PreVisualizarNotaFiscal",
        {
          notaFiscal: { TipoAmbiente: NFE_AMBIENTE, ModeloDocumento: 55, nFInfos: [buildNfePayload(input, NFE_AMBIENTE)] },
          TipoArquivo: 1,
          TipoEnvio: 1,
          mostrarTarjaPreVisualizacao: true,
        },
      );
      if (!resp.Status || !resp.Base64File) throw new Error(describeNfeError(resp));
      return json({ data: { base64: resp.Base64File, filename: `previa-${groupId ? "nota-agrupada" : "pedido"}-${input.orderId.slice(0, 8).toUpperCase()}.pdf` } });
    }

    if (action === "invoices.emit") {
      const { input, groupId, blocked: inGroup } = await loadInvoiceTarget(payload);
      input.purchaseOrder = payload?.purchaseOrder ? String(payload.purchaseOrder) : null;
      input.notes = payload?.notes ? String(payload.notes) : null;
      const problems = inGroup ? [inGroup] : checkNfe(input);
      if (problems.length) return json({ data: { problems } });

      // Depois de um 656 a SEFAZ bloqueia o CNPJ do Disk (não só o pedido), e
      // cada envio nesse tempo renova o bloqueio. Segura aqui até passar.
      const { data: blocked, error: blockErr } = await adminClient
        .from("invoices")
        .select("created_at")
        .eq("sefaz_code", 656)
        .gte("created_at", new Date(Date.now() - NFE_BLOQUEIO_MIN * 60_000).toISOString())
        .order("created_at", { ascending: false })
        .limit(1);
      if (blockErr) throw blockErr;
      if (blocked?.length) {
        const until = new Date(new Date(blocked[0].created_at).getTime() + NFE_BLOQUEIO_MIN * 60_000);
        const hora = until.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" });
        throw new Error(`A SEFAZ bloqueou a emissão por excesso de tentativas recusadas. Emita de novo a partir das ${hora}.`);
      }

      const { data: created, error: insErr } = await adminClient
        .from("invoices")
        .insert({
          order_id: groupId ? null : input.orderId,
          group_id: groupId,
          environment: NFE_AMBIENTE,
          status: "processando",
          total: input.totalAmount,
          created_by: admin.username,
        })
        .select("id")
        .single();
      if (insErr) {
        if ((insErr as { code?: string }).code === "23505") {
          throw new Error(groupId ? "Esta nota agrupada já foi emitida ou está em emissão." : "Este pedido já tem uma nota emitida ou em emissão.");
        }
        throw insErr;
      }

      let resp: NfeResponse;
      try {
        resp = await brasilNfe<NfeResponse>("EnviarNotaFiscal", buildNfePayload(input, NFE_AMBIENTE));
      } catch (err) {
        if (err instanceof BrasilNfeOffline) {
          const invoice = await updateInvoice(created.id, {
            message: "A Brasil NFe não respondeu a tempo. Toque em Atualizar status em alguns minutos.",
          });
          return json({ data: { invoice } });
        }
        await updateInvoice(created.id, { status: "erro", message: err instanceof Error ? err.message : "Erro ao emitir." });
        throw err;
      }

      const r = resp.ReturnNF;
      let patch: Record<string, unknown>;
      if (r?.Ok) {
        patch = {
          status: "autorizada",
          numero: r.Numero ?? null,
          serie: r.Serie ?? null,
          chave: r.ChaveNF ?? null,
          protocolo: r.NumeroProtocolo ?? null,
          sefaz_code: r.CodStatusRespostaSefaz ?? null,
          message: resp.Avisos?.length ? resp.Avisos.join(" · ") : null,
          xml: resp.Base64Xml ? decodeBase64Utf8(resp.Base64Xml) : null,
          authorized_at: new Date().toISOString(),
        };
      } else if (isStillProcessing(r?.CodStatusRespostaSefaz)) {
        patch = {
          sefaz_code: r?.CodStatusRespostaSefaz ?? null,
          chave: r?.ChaveNF ?? null,
          message: "A SEFAZ ainda está processando. Toque em Atualizar status em alguns minutos.",
        };
      } else {
        patch = { status: "erro", sefaz_code: r?.CodStatusRespostaSefaz ?? null, message: describeNfeError(resp) };
      }
      const invoice = await updateInvoice(created.id, patch);
      return json({ data: { invoice } });
    }

    if (action === "invoices.refresh") {
      const inv = await getInvoice(String(payload?.invoiceId || ""));
      if (inv.status !== "processando") {
        const { xml: _xml, ...rest } = inv;
        return json({ data: { invoice: rest } });
      }

      const day = 24 * 60 * 60 * 1000;
      const created = new Date(inv.created_at).getTime();
      const found = await brasilNfe<{ Notas?: { Chave?: string; Numero?: number; Serie?: string; NumeroProtocolo?: string; Status?: number }[]; Error?: string }>(
        "ObterNotasFiscais",
        {
          TipoAmbiente: inv.environment,
          TipoDocumentoFiscal: 1,
          IdentificadorInterno: inv.order_id ?? inv.group_id,
          DtInicio: new Date(created - day).toISOString().slice(0, 19),
          DtFim: new Date(Date.now() + day).toISOString().slice(0, 19),
        },
      );
      const nota = (found.Notas ?? []).find((n) => n.Chave) ?? null;

      let patch: Record<string, unknown>;
      if (nota?.Status === 1) {
        const b64 = await brasilNfe<string>("ObterArquivoNotaFiscal", { ChaveNF: nota.Chave, FileType: 1, TipoDocumentoFiscal: 1 });
        patch = {
          status: "autorizada",
          chave: nota.Chave,
          numero: nota.Numero ?? null,
          serie: nota.Serie ? Number(nota.Serie) : null,
          protocolo: nota.NumeroProtocolo ?? null,
          message: null,
          xml: typeof b64 === "string" && b64 ? decodeBase64Utf8(b64) : null,
          authorized_at: new Date().toISOString(),
        };
      } else if (nota?.Status === 2) {
        patch = { status: "cancelada", chave: nota.Chave, cancelled_at: new Date().toISOString() };
      } else if (nota?.Status === 3) {
        patch = { status: "erro", chave: nota.Chave, message: "Uso denegado pela SEFAZ. Fale com o contador." };
      } else if (Date.now() - created > 10 * 60 * 1000) {
        patch = { status: "erro", message: "A nota não chegou a ser registrada. Confira os dados e emita de novo." };
      } else {
        patch = { message: "A SEFAZ ainda está processando. Tente de novo em alguns minutos." };
      }
      const invoice = await updateInvoice(inv.id, patch);
      return json({ data: { invoice } });
    }

    if (action === "invoices.cancel") {
      const inv = await getInvoice(String(payload?.invoiceId || ""));
      const reason = String(payload?.reason || "").trim();
      if (inv.status !== "autorizada" || !inv.chave) throw new Error("Só é possível cancelar nota autorizada.");
      if (reason.length < 15) throw new Error("Descreva o motivo do cancelamento com pelo menos 15 caracteres.");

      const resp = await brasilNfe<NfeEvent>("CancelarNotaFiscal", {
        ChaveNF: inv.chave,
        Justificativa: reason.slice(0, 255),
        TipoAmbiente: inv.environment,
        TipoDocumento: 0,
      });
      if (resp.Status === 1) {
        const invoice = await updateInvoice(inv.id, { status: "cancelada", cancelled_at: new Date().toISOString(), message: `Cancelada: ${reason}` });
        // XML do cancelamento para o contador. Se falhar aqui, a aba Notas busca de novo.
        await saveInvoiceEvents(inv).catch((err) => console.error("eventos da nota", inv.id, err));
        return json({ data: { invoice } });
      }
      if (resp.Status === 2) {
        const invoice = await updateInvoice(inv.id, { message: "Cancelamento enviado e ainda em processamento na SEFAZ." });
        return json({ data: { invoice } });
      }
      throw new Error(resp.DsMotivo || resp.Error || "A SEFAZ recusou o cancelamento.");
    }

    if (action === "invoices.correct") {
      const inv = await getInvoice(String(payload?.invoiceId || ""));
      const text = String(payload?.text || "").trim();
      if (inv.status !== "autorizada" || !inv.chave) throw new Error("Só é possível corrigir nota autorizada.");
      if (text.length < 15) throw new Error("Descreva a correção com pelo menos 15 caracteres.");

      const seq = (inv.correction_seq ?? 0) + 1;
      const resp = await brasilNfe<NfeEvent>("EnviarCartaCorrecao", {
        TipoAmbiente: inv.environment,
        ChaveNF: inv.chave,
        Correcao: text.slice(0, 1000),
        NumeroSequencial: seq,
      });
      if (resp.Status !== 1) throw new Error(resp.DsMotivo || resp.Error || "A SEFAZ recusou a carta de correção.");
      const invoice = await updateInvoice(inv.id, { correction_seq: seq, message: `Carta de correção ${seq}: ${text}` });
      await saveInvoiceEvents(inv).catch((err) => console.error("eventos da nota", inv.id, err));
      return json({ data: { invoice } });
    }

    if (action === "invoices.file") {
      const inv = await getInvoice(String(payload?.invoiceId || ""));
      if (!inv.chave) throw new Error("Esta nota ainda não tem chave de acesso.");
      if (payload?.type === "xml") {
        if (!inv.xml) throw new Error("O XML desta nota não está salvo.");
        return json({ data: { content: inv.xml, filename: `NFe${inv.chave}.xml` } });
      }
      const b64 = await brasilNfe<string>("ObterArquivoNotaFiscal", { ChaveNF: inv.chave, FileType: 2, TipoDocumentoFiscal: 1 });
      if (typeof b64 !== "string" || !b64) throw new Error("A Brasil NFe não devolveu o DANFE.");
      return json({ data: { base64: b64, filename: `DANFE-${inv.numero ?? inv.chave}.pdf` } });
    }

    // ---- Arquivo das notas para o contador (aba Notas) ----
    // Dono e financeiro usam: os dois mandam o pacote ao contador.
    // Só produção: nota de homologação não tem valor fiscal. Entram autorizadas
    // e canceladas; a recusada não existe para a SEFAZ.

    if (action === "invoices.archive") {
      const dateStart = isValidDate(payload?.dateStart) ? payload.dateStart : null;
      const dateEnd = isValidDate(payload?.dateEnd) ? payload.dateEnd : null;
      const rows: any[] = [];
      for (let from = 0; ; from += 500) {
        let q = adminClient
          .from("invoices")
          .select("id, status, numero, serie, chave, total, xml, events, correction_seq, created_at, authorized_at, cancelled_at")
          .eq("environment", 1)
          .in("status", ["autorizada", "cancelada"])
          .order("serie")
          .order("numero")
          .range(from, from + 499);
        // Filtro largo pela criação da linha; o dia certo vem do dhEmi do XML.
        if (dateStart) q = q.gte("created_at", new Date(Date.parse(`${dateStart}T00:00:00${SAO_PAULO_OFFSET}`) - 86400_000).toISOString());
        if (dateEnd) q = q.lt("created_at", new Date(Date.parse(`${dateEnd}T00:00:00${SAO_PAULO_OFFSET}`) + 2 * 86400_000).toISOString());
        const { data, error } = await q;
        if (error) throw error;
        rows.push(...(data ?? []));
        if (!data || data.length < 500) break;
      }
      const notes = rows
        .map((r) => {
          const s = summarizeNfeXml(r.xml);
          const day = s.emitidaEm ?? (r.authorized_at ?? r.created_at).slice(0, 10);
          return {
            id: r.id, status: r.status, numero: r.numero, serie: r.serie, chave: r.chave,
            emitida_em: day,
            cancelada_em: r.cancelled_at,
            destinatario: s.destinatario,
            documento: s.documento,
            valor: s.valor ?? r.total,
            tem_xml: !!r.xml,
            eventos_pendentes: missingEvents({ status: r.status, correction_seq: r.correction_seq, events: r.events }),
            ibs_cbs: s.ibsCbs,
            simples_ibs_cbs: s.simplesIbsCbs,
            falta_simples_ibs_cbs: lacksSimplesIbsCbs(s),
          };
        })
        .filter((n) => (!dateStart || n.emitida_em >= dateStart) && (!dateEnd || n.emitida_em <= dateEnd));
      return json({ data: notes });
    }

    if (action === "invoices.archiveFiles") {
      const ids = Array.isArray(payload?.ids) ? payload.ids.map(String).slice(0, 300) : [];
      if (!ids.length) return json({ data: { files: [], missing: [] } });
      const { data, error } = await adminClient
        .from("invoices")
        .select("id, status, numero, serie, chave, environment, xml, events, correction_seq")
        .in("id", ids)
        .eq("environment", 1)
        .in("status", ["autorizada", "cancelada"]);
      if (error) throw error;

      const files: { path: string; content: string }[] = [];
      const missing: string[] = [];
      for (const inv of data ?? []) {
        if (!inv.chave || !inv.xml) {
          missing.push(`Nota ${inv.numero ?? "sem número"}: o XML não está salvo.`);
          continue;
        }
        let events = (inv.events ?? []) as NfeStoredEvent[];
        if (missingEvents({ ...inv, events })) {
          try {
            const found = await saveInvoiceEvents(inv);
            if (found.length) events = found;
          } catch (err) {
            console.error("eventos da nota", inv.id, err);
          }
          if (missingEvents({ ...inv, events })) {
            missing.push(`Nota ${inv.numero}: a Brasil NFe não devolveu o XML do ${inv.status === "cancelada" ? "cancelamento" : "evento"}. Baixe de novo mais tarde.`);
          }
        }
        files.push(...archiveFiles({ status: inv.status, chave: inv.chave, xml: inv.xml, events }));
      }
      return json({ data: { files, missing } });
    }

    // ---- Dados do contador (aba Notas) ----
    // Anexo do Simples e receita dos 12 meses para a alíquota de IBS e CBS do
    // Simples na nota de 2027. A Moza repassa para o painel da Brasil NFe.

    if (action === "fiscal.get") {
      const { data, error } = await adminClient
        .from("fiscal_settings")
        .select("simples_anexo, inicio_atividade, receitas, updated_by, updated_at")
        .eq("id", 1)
        .maybeSingle();
      if (error) throw error;
      return json({ data: data ?? { simples_anexo: null, inicio_atividade: null, receitas: {}, updated_by: null, updated_at: null } });
    }

    if (action === "fiscal.save") {
      const anexo = payload?.simples_anexo ?? null;
      if (anexo !== null && !["I", "II", "III", "IV", "V"].includes(anexo)) throw new Error("Escolha o anexo do Simples Nacional.");
      const inicio = payload?.inicio_atividade || null;
      if (inicio !== null && !isValidDate(inicio)) throw new Error("Data de início de atividade inválida.");
      const raw = (payload?.receitas ?? {}) as Record<string, unknown>;
      const receitas: Record<string, number> = {};
      for (const [month, value] of Object.entries(raw)) {
        if (value === null || value === "") continue;
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`Mês inválido: ${month}.`);
        const n = Math.round(Number(value) * 100) / 100;
        if (!Number.isFinite(n) || n < 0) throw new Error(`Receita inválida em ${month}.`);
        if (n > 99_999_999) throw new Error(`Receita alta demais em ${month}. Confira o número.`);
        receitas[month] = n;
      }
      const { data, error } = await adminClient
        .from("fiscal_settings")
        .upsert({
          id: 1,
          simples_anexo: anexo,
          inicio_atividade: inicio,
          receitas,
          updated_by: admin.username,
          updated_at: new Date().toISOString(),
        })
        .select("simples_anexo, inicio_atividade, receitas, updated_by, updated_at")
        .single();
      if (error) throw error;
      return json({ data });
    }

    // ---- Nota agrupada ----
    // Vários pedidos de um cliente numa NF-e só. Os pedidos não mudam; a nota
    // sai pelas ações invoices.* com groupId.

    if (action === "groups.candidates") {
      const customerId = String(payload?.customerId || "");
      // O id entra no filtro or() do PostgREST: só passa uuid.
      if (!/^[0-9a-f-]{36}$/i.test(customerId)) throw new Error("Escolha o cliente.");
      if (!isValidDate(payload?.dateStart) || !isValidDate(payload?.dateEnd)) throw new Error("Período inválido.");
      return json({ data: await groupCandidates(customerId, payload.dateStart, payload.dateEnd) });
    }

    // Pedidos marcados na lista de Pedidos: devolve os que podem ir para a
    // nota agrupada e o cliente deles, quando é um só.
    if (action === "groups.fromOrders") {
      const orderIds = [...new Set(((payload?.orderIds ?? []) as unknown[]).map(String))];
      if (!orderIds.length) throw new Error("Selecione os pedidos.");
      if (orderIds.length > 300) throw new Error("Máximo de 300 pedidos por nota agrupada.");
      const rows: any[] = [];
      // Em lotes: 300 ids numa URL só passam do limite do gateway.
      for (let i = 0; i < orderIds.length; i += 80) {
        const { data, error } = await adminClient.from("orders").select(GROUP_ORDER_SELECT).in("id", orderIds.slice(i, i + 80));
        if (error) throw error;
        rows.push(...(data ?? []));
      }
      const free = rows.filter(groupable);
      const customerIds = [...new Set(free.map((o) => o.customer_id).filter(Boolean))] as string[];
      let customer = null;
      if (customerIds.length === 1) {
        const { data, error } = await adminClient
          .from("customers")
          .select("id, name, legal_name, notes, price_model, phone, type, cnpj, cpf, ie, ie_indicator, email, created_at, addresses(id, street, number, neighborhood, city, state, complement, zip, ibge_code, reference, is_primary)")
          .eq("id", customerIds[0])
          .order("created_at", { referencedTable: "addresses", ascending: false })
          .maybeSingle();
        if (error) throw error;
        customer = data;
      }
      return json({
        data: {
          orders: free
            .map((o) => groupOrderRow(o))
            .sort((a, b) => a.delivered_on.localeCompare(b.delivered_on) || a.created_at.localeCompare(b.created_at)),
          skipped: rows.length - free.length,
          customers: customerIds.length,
          customer,
        },
      });
    }

    if (action === "groups.create") {
      const customerId = String(payload?.customerId || "");
      const addressId = payload?.addressId ? String(payload.addressId) : null;
      const orderIds = [...new Set(((payload?.orderIds ?? []) as unknown[]).map(String))];
      if (!customerId) throw new Error("Escolha o cliente.");
      if (orderIds.length < 2) throw new Error("Escolha pelo menos dois pedidos para agrupar.");
      if (orderIds.length > 300) throw new Error("Máximo de 300 pedidos por nota agrupada.");

      const { data: cust, error: custErr } = await adminClient
        .from("customers").select("id, addresses(id)").eq("id", customerId).maybeSingle();
      if (custErr) throw custErr;
      if (!cust) throw new Error("Cliente não encontrado.");
      if (addressId && !((cust.addresses ?? []) as { id: string }[]).some((a) => a.id === addressId)) {
        throw new Error("O endereço da nota precisa ser um endereço do cliente.");
      }

      // Confere de novo cada pedido: a lista pode ter mudado desde a busca.
      const rows: any[] = [];
      for (let i = 0; i < orderIds.length; i += 80) {
        const { data, error: rowsErr } = await adminClient.from("orders").select(GROUP_ORDER_SELECT).in("id", orderIds.slice(i, i + 80));
        if (rowsErr) throw rowsErr;
        rows.push(...(data ?? []));
      }
      if ((rows ?? []).length !== orderIds.length) throw new Error("Algum pedido não foi encontrado. Busque de novo.");
      const bad = ((rows ?? []) as any[]).find((o) => (o.customer_id && o.customer_id !== customerId) || !groupable(o));
      if (bad) {
        throw new Error(`O pedido ${bad.id.slice(0, 8).toUpperCase()} não pode entrar: está cancelado, em outra nota agrupada, com nota própria ou é de outro cliente. Busque de novo.`);
      }

      const { data: group, error: gErr } = await adminClient
        .from("invoice_groups")
        .insert({ customer_id: customerId, address_id: addressId, created_by: admin.username })
        .select("id")
        .single();
      if (gErr) throw gErr;
      const { error: linkErr } = await adminClient
        .from("invoice_group_orders")
        .insert(orderIds.map((order_id) => ({ group_id: group.id, order_id })));
      if (linkErr) {
        await adminClient.from("invoice_groups").delete().eq("id", group.id);
        if ((linkErr as { code?: string }).code === "23505") throw new Error("Algum pedido acabou de entrar em outra nota agrupada. Busque de novo.");
        throw linkErr;
      }
      return json({ data: { id: group.id } });
    }

    if (action === "groups.list") {
      const { data, error } = await adminClient
        .from("invoice_groups")
        .select(GROUP_SELECT)
        .is("dissolved_at", null)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return json({ data: (data ?? []).map(groupRow) });
    }

    if (action === "groups.get") {
      const { data, error } = await adminClient
        .from("invoice_groups")
        .select(GROUP_SELECT)
        .eq("id", String(payload?.groupId || ""))
        .is("dissolved_at", null)
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("Nota agrupada não encontrada.");
      return json({ data: groupRow(data) });
    }

    // Desfazer libera os pedidos. Nota viva precisa ser cancelada antes; a que
    // já foi recusada ou cancelada fica guardada no agrupamento desfeito.
    if (action === "groups.undo") {
      const groupId = String(payload?.groupId || "");
      const { data: inv, error: invErr } = await adminClient.from("invoices").select("status").eq("group_id", groupId);
      if (invErr) throw invErr;
      if ((inv ?? []).some((i) => ACTIVE_INVOICE.includes(i.status))) {
        throw new Error("Esta nota agrupada já foi emitida. Cancele a nota antes de desfazer o agrupamento.");
      }
      if ((inv ?? []).length) {
        const { error: delErr } = await adminClient.from("invoice_group_orders").delete().eq("group_id", groupId);
        if (delErr) throw delErr;
        const { error } = await adminClient.from("invoice_groups").update({ dissolved_at: new Date().toISOString() }).eq("id", groupId);
        if (error) throw error;
      } else {
        const { error } = await adminClient.from("invoice_groups").delete().eq("id", groupId);
        if (error) throw error;
      }
      return json({ ok: true });
    }

    // ---- Entradas e saídas (só o proprietário, como os relatórios) ----

    if (action === "finance.summary") {
      if (admin.role !== "admin_owner") {
        return json({ error: "Acesso negado. Apenas o proprietário pode acessar relatórios." }, 403);
      }
      const dateStart = payload?.dateStart;
      const dateEnd = payload?.dateEnd;
      if (!isValidDate(dateStart) || !isValidDate(dateEnd)) throw new Error("Período inválido.");

      const [cashRes, entriesRes] = await Promise.all([
        adminClient.rpc("get_cash_by_payment_method", { date_start: dateStart, date_end: dateEnd }),
        adminClient
          .from("cash_flow_entries")
          .select("id, kind, category, description, amount, entry_date, created_by, created_at")
          .gte("entry_date", dateStart)
          .lte("entry_date", dateEnd)
          .order("entry_date", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(2000),
      ]);
      if (cashRes.error) throw cashRes.error;
      if (entriesRes.error) throw entriesRes.error;

      // Vendas pelo regime de caixa, o mesmo número do relatório Caixa.
      const sales = Math.round(((cashRes.data ?? []) as any[]).reduce((s, r) => s + Number(r.total ?? 0) * 100, 0)) / 100;
      return json({
        data: {
          sales,
          entries: (entriesRes.data ?? []).map((e: any) => ({ ...e, amount: Number(e.amount) })),
        },
      });
    }

    if (action === "finance.save") {
      if (admin.role !== "admin_owner") return json({ error: "Acesso negado." }, 403);
      const e = (payload?.entry ?? {}) as Record<string, unknown>;
      const kind = e.kind === "entrada" ? "entrada" : e.kind === "saida" ? "saida" : null;
      if (!kind) throw new Error("Escolha entrada ou saída.");
      const category = String(e.category || "");
      if (!FINANCE_CATEGORIES[kind].includes(category)) throw new Error("Escolha a categoria.");
      const amount = Math.round(Number(e.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Informe o valor.");
      if (amount > 9_999_999) throw new Error("Valor alto demais. Confira o número.");
      if (!isValidDate(e.entry_date)) throw new Error("Informe a data.");
      const row = {
        kind,
        category,
        amount,
        entry_date: e.entry_date,
        description: String(e.description ?? "").trim().slice(0, 200) || null,
        updated_by: admin.username,
        updated_at: new Date().toISOString(),
      };
      if (e.id) {
        const { error } = await adminClient.from("cash_flow_entries").update(row).eq("id", String(e.id));
        if (error) throw error;
      } else {
        const { error } = await adminClient.from("cash_flow_entries").insert({ ...row, created_by: admin.username });
        if (error) throw error;
      }
      return json({ ok: true });
    }

    if (action === "finance.delete") {
      if (admin.role !== "admin_owner") return json({ error: "Acesso negado." }, 403);
      const { error } = await adminClient.from("cash_flow_entries").delete().eq("id", String(payload?.id || ""));
      if (error) throw error;
      return json({ ok: true });
    }

    // ---- Riders ----
    if (action === "riders.list") {
      const { data, error } = await adminClient
        .from("delivery_riders")
        .select("*")
        .order("sort_order");
      if (error) throw error;
      return json({ data });
    }

    if (action === "riders.save") {
      const rider = payload as { id?: string; label: string; name: string; active?: boolean; sort_order?: number };
      if (!rider.label || !rider.name) throw new Error("Label e nome são obrigatórios.");
      if (rider.id) {
        const { error } = await adminClient.from("delivery_riders").update({
          label: rider.label, name: rider.name, active: rider.active ?? true, sort_order: rider.sort_order ?? 0,
        }).eq("id", rider.id);
        if (error) throw error;
      } else {
        const { error } = await adminClient.from("delivery_riders").insert({
          label: rider.label, name: rider.name, sort_order: rider.sort_order ?? 0,
        });
        if (error) throw error;
      }
      return json({ ok: true });
    }

    if (action === "orders.setRider") {
      const orderId = payload?.orderId as string;
      const riderId = payload?.riderId as string | null;
      if (!orderId) throw new Error("Pedido inválido.");
      const { error } = await adminClient.from("orders").update({ rider_id: riderId || null }).eq("id", orderId);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "riders.delete") {
      const riderId = payload?.riderId as string;
      if (!riderId) throw new Error("ID do motoboy é obrigatório.");

      // Check if rider has linked orders
      const { count, error: countErr } = await adminClient
        .from("orders")
        .select("id", { count: "exact", head: true })
        .eq("rider_id", riderId);
      if (countErr) throw countErr;

      if ((count ?? 0) > 0) {
        // Unlink orders first, then delete
        const { error: unlinkErr } = await adminClient
          .from("orders")
          .update({ rider_id: null })
          .eq("rider_id", riderId);
        if (unlinkErr) throw unlinkErr;
      }

      const { error } = await adminClient.from("delivery_riders").delete().eq("id", riderId);
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === "orders.saveCustomerFromOrder") {
      const orderId = payload?.orderId as string;
      const customer = payload?.customer as { name: string; phone?: string; type?: "PF" | "PJ" };
      const address = payload?.address as { street: string; number: string; neighborhood: string; city?: string; complement?: string } | undefined;
      if (!orderId) throw new Error("Pedido inválido.");
      if (!customer?.name) throw new Error("Nome do cliente é obrigatório.");

      const phone = normalizePhone(customer.phone || "");

      // Create customer
      const { data: newCustomer, error: custErr } = await adminClient
        .from("customers")
        .insert({ name: customer.name, phone: phone || null, type: customer.type || "PF" })
        .select("id")
        .single();
      if (custErr) throw custErr;

      // Create address if provided
      let addressId: string | null = null;
      if (address?.street && address?.number) {
        const { data: addrRow, error: addrErr } = await adminClient
          .from("addresses")
          .insert({
            customer_id: newCustomer.id,
            street: address.street, number: address.number,
            neighborhood: address.neighborhood || "—",
            city: address.city || "Santo André", state: "SP",
            complement: address.complement || null,
            is_primary: true,
          })
          .select("id")
          .single();
        if (addrErr) throw addrErr;
        addressId = addrRow.id;
      }

      // Link customer to order
      const updateData: any = { customer_id: newCustomer.id };
      if (addressId) updateData.address_id = addressId;
      const { error: orderErr } = await adminClient.from("orders").update(updateData).eq("id", orderId);
      if (orderErr) throw orderErr;

      return json({ data: { customer_id: newCustomer.id } });
    }

    // Vincula, troca ou remove o cliente de qualquer pedido (ex.: pediu nota só
    // depois de fechar). Só mexe no cliente; o endereço do pedido fica como está.
    // Nota já emitida não muda: o XML guardado continua com o destinatário dela.
    if (action === "orders.linkCustomer") {
      const orderId = payload?.orderId as string;
      const customerId = (payload?.customerId as string | null) || null;
      if (!orderId) throw new Error("Pedido inválido.");

      let customer = null;
      if (customerId) {
        const { data, error: custErr } = await adminClient
          .from("customers")
          .select("id, name, phone, cnpj, type")
          .eq("id", customerId)
          .single();
        if (custErr || !data) throw new Error("Cliente não encontrado.");
        customer = data;
      }

      const { data: updated, error: updErr } = await adminClient
        .from("orders")
        .update({ customer_id: customerId, updated_at: new Date().toISOString(), updated_by: admin.username })
        .eq("id", orderId)
        .select("id");
      if (updErr) throw updErr;
      if (!updated?.length) throw new Error("Pedido não encontrado.");

      return json({ data: { customer } });
    }

    if (action === "riders.stats") {
      // Get stats for riders: count of orders and sum of items for delivered orders
      const riderIds = (payload?.riderIds || []) as string[];
      if (riderIds.length === 0) return json({ data: {} });

      const { data: orders, error } = await adminClient
        .from("orders")
        .select("rider_id, order_items(qty)")
        .in("rider_id", riderIds)
        .eq("status", "entregue");
      if (error) throw error;

      const stats: Record<string, { pedidos: number; galoes: number }> = {};
      for (const o of (orders || [])) {
        const rid = (o as any).rider_id;
        if (!rid) continue;
        if (!stats[rid]) stats[rid] = { pedidos: 0, galoes: 0 };
        stats[rid].pedidos++;
        stats[rid].galoes += ((o as any).order_items || []).reduce((s: number, i: any) => s + (i.qty || 0), 0);
      }
      return json({ data: stats });
    }

    if (action === "riders.dailyStats") {
      const riderIds = (payload?.riderIds || []) as string[];
      const dateFrom = isValidDate(payload?.dateFrom) ? payload.dateFrom : "";
      const dateTo = isValidDate(payload?.dateTo) ? payload.dateTo : "";
      if (riderIds.length === 0) return json({ data: {} });

      // Pagina para não parar nas 1.000 linhas por consulta; o dia é o de São Paulo.
      const BATCH = 1000;
      const orders: any[] = [];
      for (let from = 0; from < 50000; from += BATCH) {
        let query = adminClient
          .from("orders")
          .select("id, rider_id, created_at, order_items(qty, product_id, products(name, category_id, product_categories(name)))")
          .in("rider_id", riderIds);
        if (dateFrom) query = query.gte("created_at", `${dateFrom}T00:00:00${SAO_PAULO_OFFSET}`);
        if (dateTo) query = query.lte("created_at", `${dateTo}T23:59:59.999${SAO_PAULO_OFFSET}`);
        const { data, error } = await query.order("created_at", { ascending: false }).order("id").range(from, from + BATCH - 1);
        if (error) throw error;
        orders.push(...(data || []));
        if (!data || data.length < BATCH) break;
      }

      // Group by rider then by day, counting only galão items
      const result: Record<string, { dia: string; total_galoes: number; total_pedidos: number }[]> = {};
      const riderDayMap: Record<string, Record<string, { galoes: number; orderIds: Set<string> }>> = {};

      for (const o of orders) {
        const rid = o.rider_id;
        if (!rid) continue;
        const day = new Date(o.created_at).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
        if (!riderDayMap[rid]) riderDayMap[rid] = {};
        if (!riderDayMap[rid][day]) riderDayMap[rid][day] = { galoes: 0, orderIds: new Set() };

        riderDayMap[rid][day].orderIds.add(o.id || day);
        for (const item of (o.order_items || [])) {
          const catName = (item.products?.product_categories?.name || "").toLowerCase();
          // Count only galão category items
          if (catName.includes("gal")) {
            riderDayMap[rid][day].galoes += item.qty || 0;
          }
        }
      }

      for (const rid of Object.keys(riderDayMap)) {
        result[rid] = Object.entries(riderDayMap[rid])
          .map(([dia, v]) => ({ dia, total_galoes: v.galoes, total_pedidos: v.orderIds.size }))
          .sort((a, b) => b.dia.localeCompare(a.dia));
      }

      return json({ data: result });
    }

    if (action === "orders.togglePixPaid") {
      const orderId = payload?.orderId as string;
      if (!orderId) throw new Error("Pedido inválido.");
      const { data: order, error: fetchErr } = await adminClient
        .from("orders")
        .select("pix_paid")
        .eq("id", orderId)
        .single();
      if (fetchErr) throw fetchErr;
      const newVal = !order.pix_paid;
      const { error } = await adminClient
        .from("orders")
        .update({ pix_paid: newVal, pix_paid_at: newVal ? new Date().toISOString() : null })
        .eq("id", orderId);
      if (error) throw error;
      return json({ data: { pix_paid: newVal, pix_paid_at: newVal ? new Date().toISOString() : null } });
    }

    if (action === "orders.dismissReminders") {
      const orderIds = (payload?.orderIds || []) as string[];
      if (orderIds.length === 0) return json({ ok: true });
      const { error } = await adminClient
        .from("orders")
        .update({ reminder_dismissed: true })
        .in("id", orderIds);
      if (error) throw error;
      return json({ ok: true });
    }

    // Troca só o bloco de pagamento, sem mexer em itens, endereço ou status.
    // Vale para pedido já entregue: é o caminho de correção quando o
    // combinado mudou na porta do cliente.
    if (action === "orders.updatePayment") {
      const orderId = payload?.orderId as string;
      if (!orderId) throw new Error("Pedido inválido.");

      const { data: order, error: fetchError } = await adminClient
        .from("orders")
        .select("id, status")
        .eq("id", orderId)
        .maybeSingle();
      if (fetchError) throw fetchError;
      if (!order) throw new Error("Pedido não encontrado.");

      const payment = normalizePaymentUpdate((payload?.payment ?? {}) as Record<string, unknown>);

      const { error } = await adminClient
        .from("orders")
        .update({
          ...payment,
          ...pixResetFields(payment),
          updated_at: new Date().toISOString(),
          updated_by: admin.username,
        })
        .eq("id", orderId);
      if (error) throw error;

      return json({ data: { ok: true, ...payment } });
    }

    if (action === "orders.bulkUpdate") {
      const orderIds = (payload?.orderIds || []) as string[];
      const updates = (payload?.updates || {}) as Record<string, unknown>;
      if (!Array.isArray(orderIds) || orderIds.length === 0) throw new Error("Nenhum pedido selecionado");
      if (orderIds.length > 500) throw new Error("Máximo de 500 pedidos por operação");

      const allowed: Record<string, unknown> = {};
      if (typeof updates.status === "string") allowed.status = updates.status;
      if (updates.rider_id === null || typeof updates.rider_id === "string") allowed.rider_id = updates.rider_id;
      if (updates.payment_method === null || typeof updates.payment_method === "string") {
        const method = updates.payment_method as string | null;
        if (method && !PAYMENT_METHODS.includes(method)) throw new Error("Forma de pagamento inválida.");
        // Trocar a forma em lote desfaz o pagamento dividido: uma forma só
        // não pode conviver com as parcelas antigas no relatório de caixa.
        Object.assign(allowed, {
          payment_method: method,
          payment_method_2: null,
          payment_amount_1: null,
          payment_amount_2: null,
          change_for_2: null,
          is_split_payment: false,
        });
        if (method !== "pix") {
          allowed.pix_paid = false;
          allowed.pix_paid_at = null;
        }
      }

      if (Object.keys(allowed).length === 0) throw new Error("Nenhum campo válido para atualizar");

      if (typeof allowed.status === "string") {
        // Pedido por pedido: status e estoque juntos; a falta de estoque em um
        // não trava o resto do lote.
        const failed = await setOrdersStatus(orderIds, allowed.status, admin.username);
        delete allowed.status;
        if (Object.keys(allowed).length > 0) {
          const { error } = await adminClient.from("orders").update(allowed).in("id", orderIds);
          if (error) throw error;
        }
        return json({ data: { ok: failed.length === 0, count: orderIds.length - failed.length, failed } });
      }

      const { error } = await adminClient
        .from("orders")
        .update(allowed)
        .in("id", orderIds);
      if (error) throw error;
      return json({ data: { ok: true, count: orderIds.length } });
    }

    if (action === "orders.bulkDelete") {
      const orderIds = (payload?.orderIds || []) as string[];
      if (!Array.isArray(orderIds) || orderIds.length === 0) throw new Error("Nenhum pedido selecionado");
      if (orderIds.length > 500) throw new Error("Máximo de 500 pedidos por operação");

      const { data: rows, error: rowsErr } = await adminClient
        .from("orders")
        .select("id,status")
        .in("id", orderIds);
      if (rowsErr) throw rowsErr;
      const candidates = (rows ?? []).filter((r) => r.status !== "entregue").map((r) => r.id);
      const skipped = orderIds.length - candidates.length;

      // Nota de produção autorizada ou cancelada é documento fiscal com guarda
      // de 5 anos: o pedido dela não é excluído. Nota de teste (homologação) e
      // tentativa recusada saem junto com o pedido.
      let skippedFiscal = 0;
      let deletable = candidates;
      if (candidates.length > 0) {
        const { data: inv, error: invErr } = await adminClient
          .from("invoices")
          .select("order_id, environment, status")
          .in("order_id", candidates);
        if (invErr) throw invErr;
        const fiscal = new Set(
          (inv ?? []).filter((i) => i.environment === 1 && i.status !== "erro").map((i) => i.order_id),
        );
        // Pedido de nota agrupada já emitida também é guardado.
        const { data: links, error: linkErr } = await adminClient
          .from("invoice_group_orders")
          .select("order_id, invoice_groups(invoices(environment, status))")
          .in("order_id", candidates);
        if (linkErr) throw linkErr;
        for (const l of (links ?? []) as any[]) {
          const groupInvoices = (l.invoice_groups?.invoices ?? []) as { environment: number; status: string }[];
          if (groupInvoices.some((i) => i.environment === 1 && i.status !== "erro")) fiscal.add(l.order_id);
        }
        skippedFiscal = fiscal.size;
        deletable = candidates.filter((id) => !fiscal.has(id));
      }

      // Ordem importa: o pedido só some depois de tudo que aponta para ele, e
      // nada é apagado se a consulta acima falhar.
      if (deletable.length > 0) {
        const { error: invDelErr } = await adminClient.from("invoices").delete().in("order_id", deletable);
        if (invDelErr) throw invDelErr;
        const { error: linkDelErr } = await adminClient.from("invoice_group_orders").delete().in("order_id", deletable);
        if (linkDelErr) throw linkDelErr;
        const { error: itemsErr } = await adminClient.from("order_items").delete().in("order_id", deletable);
        if (itemsErr) throw itemsErr;
        const { error } = await adminClient.from("orders").delete().in("id", deletable);
        if (error) throw error;
      }
      return json({ data: { ok: true, deleted: deletable.length, deletedIds: deletable, skipped, skippedFiscal } });
    }

    if (action === "export.table") {
      if (admin.role !== "admin_owner") {
        return json({ error: "Acesso negado." }, 403);
      }
      const allowedTables = [
        "addresses","admin_users","customers","delivery_riders","order_items",
        "orders","product_categories","products","stock_movements","user_roles",
        "wholesale_price_tiers",
      ];
      const table = payload?.table as string;
      if (!table || !allowedTables.includes(table)) {
        return json({ error: "Tabela inválida" }, 400);
      }
      const from = typeof payload?.from === "number" ? payload.from : 0;
      const rawLimit = typeof payload?.limit === "number" ? payload.limit : 1000;
      const limit = Math.min(Math.max(rawLimit, 1), 1000);
      const orderBy = typeof payload?.orderBy === "string" && payload.orderBy ? payload.orderBy : "id";
      const { data, error, count } = await adminClient
        .from(table)
        .select("*", { count: "exact" })
        .order(orderBy, { ascending: true })
        .range(from, from + limit - 1);
      if (error) throw error;
      return json({ data: { rows: data, total: count } });
    }

    return json({ error: "Ação inválida" }, 400);
  } catch (error) {
    console.error("admin-panel error", error);

    // P0001 = RAISE EXCEPTION nas funções do banco: mensagens de negócio
    // escritas para o usuário (ex.: estoque insuficiente), não vazam internals
    const errorCode = (error as { code?: string })?.code;
    const isAppError =
      error instanceof Error &&
      (!errorCode || errorCode === "P0001") &&
      !error.message.includes("violates") &&
      !error.message.includes("constraint");

    const message = isAppError
      ? error.message
      : "Erro interno ao processar a requisição.";

    return json({ error: message }, 400);
  }
});
