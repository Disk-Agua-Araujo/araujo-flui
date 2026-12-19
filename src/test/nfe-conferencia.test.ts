import { describe, it, expect } from "vitest";
import { buildNfePayload, checkNfe, isFreightItem, nfeFixes, taxProblem, type NfeInput } from "../../supabase/functions/_shared/nfe";

const item = (over: Partial<NfeInput["items"][number]> = {}): NfeInput["items"][number] => ({
  productId: "a1b2c3d4-0000-0000-0000-000000000000",
  name: "Galão Crystal Premier 20L",
  qty: 2,
  unitPrice: 15,
  ncm: "22011000",
  cest: "0302500",
  cfop: "5102",
  cstCsosn: "102",
  pisCofinsCst: "49",
  origem: 0,
  unidade: "UN",
  taxGroup: null,
  ...over,
});

const base = (over: Partial<NfeInput> = {}): NfeInput => ({
  orderId: "9f86d081-884c-7d65-9a2f-eaa0c55ad015",
  channel: "whatsapp",
  fulfillmentType: "delivery",
  totalAmount: 30,
  payment: { method: "pix", method2: null, amount1: null, amount2: null, isSplit: false, dueDate: null, paidAt: null },
  customer: { name: "Maria Silva", type: "PF", cpf: "52998224725", cnpj: null, ie: null, ieIndicator: null, email: null, phone: null },
  address: { street: "Rua A", number: "10", neighborhood: "Centro", city: "Santo André", state: "SP", zip: "09015000", complement: null, ibge: "3547809" },
  items: [item()],
  ...over,
});

describe("Conferência da tributação do item", () => {
  it("água sem substituição tributária (5102 com 102) passa", () => {
    expect(taxProblem(item())).toBeNull();
    expect(checkNfe(base())).toEqual([]);
  });

  it("barra o CFOP 5405 com CSOSN 102, como saiu nas 117 notas do Crystal Premier", () => {
    const problems = checkNfe(base({ items: [item({ cfop: "5405", pisCofinsCst: "02" })] }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/CFOP 5405 .* pede o CSOSN 500, e está 102/);
    // E o produto aparece no "Completar agora" para corrigir.
    expect(nfeFixes(base({ items: [item({ cfop: "5405" })] })).products).toHaveLength(1);
  });

  it("CSOSN 500 só com CFOP 5405, e 5405 com 500 passa (refrigerante)", () => {
    expect(taxProblem(item({ cfop: "5102", cstCsosn: "500" }))).toMatch(/pede o CFOP 5405/);
    expect(taxProblem(item({ cfop: "5405", cstCsosn: "500" }))).toBeNull();
  });

  it("barra CSOSN que não existe, PIS/COFINS de entrada e CEST incompleto", () => {
    expect(taxProblem(item({ cstCsosn: "00" }))).toMatch(/CSOSN 00 não existe/);
    expect(taxProblem(item({ pisCofinsCst: "50" }))).toMatch(/é de entrada/);
    expect(taxProblem(item({ cest: "03025" }))).toMatch(/7 dígitos/);
    expect(taxProblem(item({ cest: null }))).toBeNull();
  });
});

describe("Frete cobrado como produto", () => {
  const frete = item({ productId: "f0000000-0000-0000-0000-000000000000", name: "frete", qty: 1, unitPrice: 5, ncm: null, cest: null, cfop: null, cstCsosn: null, pisCofinsCst: null });

  it("reconhece o produto de frete, também na nota agrupada", () => {
    expect(isFreightItem("frete")).toBe(true);
    expect(isFreightItem(" Taxa de entrega ")).toBe(true);
    expect(isFreightItem("frete (pedido AB12CD34)")).toBe(true);
    expect(isFreightItem("Galão crystal 20L")).toBe(false);
  });

  it("não pede NCM do frete e manda o valor no campo de frete", () => {
    const input = base({ totalAmount: 35, items: [item(), frete] });
    expect(checkNfe(input)).toEqual([]);
    expect(nfeFixes(input).products).toEqual([]);
    const p = buildNfePayload(input, 2) as any;
    expect(p.Produtos).toHaveLength(1);
    expect(p.Produtos[0].ValorTotal).toBe(30);
    expect(p.Produtos[0].ValorFrete).toBe(5);
    expect(p.Produtos[0].ValorDesconto).toBeUndefined();
  });

  it("desconto do pedido sai da mercadoria e o frete vai inteiro", () => {
    const p = buildNfePayload(base({ totalAmount: 32, items: [item(), frete] }), 2) as any;
    expect(p.Produtos[0].ValorDesconto).toBe(3);
    expect(p.Produtos[0].ValorFrete).toBe(5);
  });

  it("pedido só com frete não vira nota", () => {
    expect(checkNfe(base({ totalAmount: 5, items: [frete] }))).toContain("O pedido só tem frete. A nota precisa de pelo menos uma mercadoria.");
  });
});
