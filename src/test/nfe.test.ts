import { describe, it, expect } from "vitest";
import { buildNfePayload, checkNfe, describeNfeError, HOMOLOGACAO_NOME, nfeFixes, SIMPLES_OBS, type NfeInput } from "../../supabase/functions/_shared/nfe";

const item = (over: Partial<NfeInput["items"][number]> = {}): NfeInput["items"][number] => ({
  productId: "a1b2c3d4-0000-0000-0000-000000000000",
  name: "Galão Crystal 20L",
  qty: 2,
  unitPrice: 15,
  ncm: "22011000",
  cest: "0300400",
  cfop: "5405",
  cstCsosn: "500",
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
  customer: { name: "Maria Silva", type: "PF", cpf: "52998224725", cnpj: null, ie: null, ieIndicator: null, email: null, phone: "11988887777" },
  address: { street: "Rua A", number: "10", neighborhood: "Centro", city: "Santo André", state: "SP", zip: "09015000", complement: null, ibge: "3547809" },
  items: [item()],
  ...over,
});

describe("checkNfe", () => {
  it("pedido completo não tem pendência", () => {
    expect(checkNfe(base())).toEqual([]);
  });

  it("aponta o que falta em linguagem de balcão", () => {
    const problems = checkNfe(base({
      customer: { ...base().customer!, cpf: null },
      address: { ...base().address!, zip: null },
      items: [item({ unitPrice: null, ncm: null, cfop: null })],
    }));
    expect(problems).toEqual([
      "Falta o CPF de Maria Silva. Preencha no cadastro do cliente.",
      "Falta o CEP do endereço.",
      "Galão Crystal 20L: sem preço no pedido.",
      "Galão Crystal 20L: falta o NCM no cadastro do produto.",
      "Galão Crystal 20L: falta a tributação (grupo tributário, ou CFOP e CST) no cadastro do produto.",
    ]);
    expect(checkNfe(base({ totalAmount: 0 }))).toEqual(["O pedido está sem valor."]);
  });

  it("empresa sem IE e sem situação no ICMS precisa completar o cadastro", () => {
    const pj = { name: "Loja X", type: "PJ" as const, cpf: null, cnpj: "11222333000181", ie: null, ieIndicator: null, email: null, phone: null };
    expect(checkNfe(base({ customer: pj }))).toEqual(["Falta a situação no ICMS de Loja X (contribuinte, isento ou não contribuinte)."]);
    expect(checkNfe(base({ customer: { ...pj, ieIndicator: 2 } }))).toEqual([]);
  });

  it("nota sai com a razão social quando existe", () => {
    const p = buildNfePayload(base({ customer: { ...base().customer!, legalName: "MARIA SILVA ME" } }), 1) as any;
    expect(p.Cliente.NmCliente).toBe("MARIA SILVA ME");
  });

  it("bloqueia entrega em outro estado, que tem outra tributação", () => {
    expect(checkNfe(base({ address: { ...base().address!, state: "pr" } }))).toEqual([
      "Entrega em outro estado (PR): a nota interestadual tem outra tributação. Fale com o contador antes de emitir.",
    ]);
  });

  it("grupo tributário dispensa CFOP, CST e PIS/COFINS", () => {
    expect(checkNfe(base({ items: [item({ cfop: null, cstCsosn: null, pisCofinsCst: null, taxGroup: "AGUA" })] }))).toEqual([]);
  });

  it("CFOP de entrada (1102 da nota do fornecedor) não sai junto com a venda", () => {
    const input = base({ items: [item(), item({ productId: "b2", name: "Caixa de copo descartavel", cfop: "1102" })] });
    expect(checkNfe(input)).toEqual(["Caixa de copo descartavel: o CFOP 1102 é de entrada (compra). Na venda use o de saída, normalmente 5102."]);
    // O "Completar agora" mostra o produto para trocar o CFOP.
    expect(nfeFixes(input).products.map((p) => p.name)).toEqual(["Caixa de copo descartavel"]);
  });

  it("sem grupo, cobra o CST de PIS/COFINS", () => {
    expect(checkNfe(base({ items: [item({ pisCofinsCst: null })] }))).toEqual([
      "Galão Crystal 20L: falta o CST de PIS/COFINS no cadastro do produto.",
    ]);
  });
});

describe("buildNfePayload", () => {
  it("monta cliente PF, item e pagamento Pix", () => {
    const p = buildNfePayload(base(), 2) as any;
    expect(p).toMatchObject({
      TipoAmbiente: 2,
      ModeloDocumento: 55,
      IndicadorPresenca: 3,
      ConsumidorFinal: true,
      IdentificadorInterno: "9f86d081-884c-7d65-9a2f-eaa0c55ad015",
      Cliente: { CpfCnpj: "52998224725", IndicadorIe: 9, Endereco: { CodMunicipio: "3547809", Cep: "09015000" } },
      Pagamentos: [{ IndicadorPagamento: 0, FormaPagamento: "20", VlPago: 30 }],
      Transporte: { ModalidadeFrete: 3 },
    });
    expect(p.Produtos[0]).toMatchObject({
      NCM: "22011000", CEST: "0300400", CFOP: 5405, Quantidade: 2, ValorUnitario: 15, ValorTotal: 30,
      Imposto: {
        ICMS: { CodSituacaoTributaria: "500" },
        PIS: { CodSituacaoTributaria: "49", Aliquota: 0 },
        COFINS: { CodSituacaoTributaria: "49", Aliquota: 0 },
      },
    });
  });

  it("rateia o desconto pelos itens e a soma fecha no centavo", () => {
    const p = buildNfePayload(base({
      totalAmount: 40,
      items: [item({ qty: 1, unitPrice: 13 }), item({ qty: 1, unitPrice: 15.5 }), item({ qty: 1, unitPrice: 13 })],
    }), 2) as any;
    const discounts = p.Produtos.map((x: any) => x.ValorDesconto ?? 0);
    const totalDiscount = Math.round(discounts.reduce((s: number, d: number) => s + d, 0) * 100);
    expect(totalDiscount).toBe(150);
  });

  it("total acima da soma vira outras despesas no último item", () => {
    const p = buildNfePayload(base({ totalAmount: 32 }), 2) as any;
    expect(p.Produtos[0].ValorOutrasDespesas).toBe(2);
  });

  it("empresa contribuinte manda IE e não é consumidor final", () => {
    const p = buildNfePayload(base({
      customer: { name: "Mercado Bom", type: "PJ", cpf: null, cnpj: "11.222.333/0001-81", ie: "123.456.789.110", ieIndicator: 1, email: "a@b.com", phone: null },
    }), 1) as any;
    expect(p.Cliente).toMatchObject({ CpfCnpj: "11222333000181", IndicadorIe: 1, Ie: "123456789110" });
    expect(p.ConsumidorFinal).toBe(false);
    expect(p.EnviarEmail).toBe(true);
  });

  it("empresa isenta de IE vai como não contribuinte em SP (rejeição 805) e como isenta onde é aceito", () => {
    const isenta = { name: "CVC ATRIUM", type: "PJ" as const, cpf: null, cnpj: "11763247000186", ie: null, ieIndicator: 2, email: null, phone: null };
    const sp = buildNfePayload(base({ customer: isenta }), 2) as any;
    expect(sp.Cliente.IndicadorIe).toBe(9);
    expect(sp.ConsumidorFinal).toBe(true);
    const rj = buildNfePayload(base({ customer: isenta, address: { ...base().address!, state: "RJ" } }), 2) as any;
    expect(rj.Cliente.IndicadorIe).toBe(2);
  });

  it("pagamento dividido gera duas formas; a prazo vira crediário", () => {
    const split = buildNfePayload(base({
      payment: { method: "cash", method2: "card", amount1: 10, amount2: 20, isSplit: true, dueDate: null, paidAt: null },
    }), 2) as any;
    expect(split.Pagamentos).toEqual([
      { IndicadorPagamento: 0, FormaPagamento: "01", VlPago: 10 },
      { IndicadorPagamento: 0, FormaPagamento: "99", VlPago: 20, Descricao: "Cartão" },
    ]);
    const prazo = buildNfePayload(base({
      payment: { method: null, method2: null, amount1: null, amount2: null, isSplit: false, dueDate: "2026-11-01", paidAt: null },
    }), 2) as any;
    expect(prazo.Pagamentos).toEqual([{ IndicadorPagamento: 1, FormaPagamento: "05", VlPago: 30 }]);
  });

  it("em homologação o destinatário leva o nome exigido pela SEFAZ; em produção, o nome real", () => {
    expect((buildNfePayload(base(), 2) as any).Cliente.NmCliente).toBe(HOMOLOGACAO_NOME);
    expect((buildNfePayload(base(), 1) as any).Cliente.NmCliente).toBe("Maria Silva");
  });

  it("retirada na loja é presencial e sem transporte", () => {
    const p = buildNfePayload(base({ fulfillmentType: "pickup" }), 2) as any;
    expect(p.IndicadorPresenca).toBe(1);
    expect(p.Transporte.ModalidadeFrete).toBe(9);
  });
});

describe("recusas da SEFAZ explicadas", () => {
  it("234 manda conferir a IE e 656 manda esperar", () => {
    expect(describeNfeError({ ReturnNF: { CodStatusRespostaSefaz: 234, DsStatusRespostaSefaz: "Rejeição: IE do destinatário não vinculada ao CNPJ" } }))
      .toContain("Confira a IE no Cadesp");
    expect(describeNfeError({ ReturnNF: { CodStatusRespostaSefaz: 656, DsStatusRespostaSefaz: "Rejeição: Consumo Indevido" } }))
      .toContain("Espere 60 minutos");
  });
});

describe("nfeFixes", () => {
  it("lista o que dá para completar no bloco da nota", () => {
    const f = nfeFixes(base({
      customerId: "c1",
      addressId: "a1",
      customer: { name: "Loja X", type: "PJ", cpf: null, cnpj: "11222333000181", ie: null, ieIndicator: null, email: null, phone: null },
      address: { ...base().address!, zip: null, ibge: null },
      items: [item({ ncm: null }), item({ ncm: null }), item({ productId: "outro", name: "Gelo" })],
    }));
    expect(f.products.map((p) => p.id)).toEqual(["a1b2c3d4-0000-0000-0000-000000000000"]);
    expect(f.customer?.needs).toEqual(["ie"]);
    expect(f.address).toEqual({ id: "a1", label: "Rua A, 10", zip: null, needs: ["zip"] });
    expect(f.prices).toEqual([]);
  });

  it("bairro \"—\" bloqueia a nota e entra para completar", () => {
    const input = base({ customerId: "c1", addressId: "a1", address: { ...base().address!, neighborhood: "—" } });
    expect(checkNfe(input)).toContain("Falta o bairro do endereço.");
    expect(nfeFixes(input).address).toEqual({ id: "a1", label: "Rua A, 10", zip: "09015000", needs: ["neighborhood"] });
  });

  it("cadastro completo não pede nada", () => {
    expect(nfeFixes(base({ customerId: "c1", addressId: "a1" }))).toEqual({ prices: [], products: [], customer: null, address: null });
  });

  it("item sem preço entra para completar no próprio pedido", () => {
    const f = nfeFixes(base({ items: [item({ unitPrice: null, name: "Galão crystal 20L", qty: 2 })] }));
    expect(f.prices).toEqual([{ productId: "a1b2c3d4-0000-0000-0000-000000000000", name: "Galão crystal 20L", qty: 2 }]);
  });
});

describe("observação da nota", () => {
  it("leva o pedido, o pedido de compra do cliente e a frase do Simples", () => {
    const p = buildNfePayload(base({ purchaseOrder: " 056725 " }), 1) as any;
    expect(p.Observacao).toBe(`Pedido 9F86D081 - Nº Pedido de compras: 056725 - ${SIMPLES_OBS}`);
  });
});

describe("observações digitadas na nota", () => {
  it("entram antes da frase do Simples, com quebra de linha virando barra", () => {
    const p = buildNfePayload(base({ notes: "  Pagamento via PIX até dia 10\n\nEntrega na portaria  " }), 1) as any;
    expect(p.Observacao).toBe(`Pedido 9F86D081 - Pagamento via PIX até dia 10 / Entrega na portaria - ${SIMPLES_OBS}`);
  });

  it("observação vazia não aparece", () => {
    const p = buildNfePayload(base({ notes: "   " }), 1) as any;
    expect(p.Observacao).toBe(`Pedido 9F86D081 - ${SIMPLES_OBS}`);
  });
});

describe("describeNfeError", () => {
  it("junta motivo da SEFAZ e erros da API", () => {
    expect(describeNfeError({
      ReturnNF: { CodStatusRespostaSefaz: 237, DsStatusRespostaSefaz: "Rejeição: CPF do destinatário inválido" },
      erros: [{ descricao: "CPF inválido.", correcao: "Confira o cadastro." }],
    })).toBe("237: Rejeição: CPF do destinatário inválido · CPF inválido. Confira o cadastro.");
  });

  it("duplicidade de número explica o que fazer", () => {
    expect(describeNfeError({
      ReturnNF: { CodStatusRespostaSefaz: 539, DsStatusRespostaSefaz: "Rejeição: Duplicidade de NF-e com diferença na Chave de Acesso" },
    })).toBe("539: Rejeição: Duplicidade de NF-e com diferença na Chave de Acesso · Esse número de nota já foi usado. Ajuste a série ou o próximo número no painel da Brasil NFe e emita de novo.");
  });
});
