// Arquivo das notas para o contador: lê o XML autorizado (nfeProc) e monta
// os nomes dos arquivos do pacote. TypeScript puro, sem import: a edge
// function usa e os testes do vitest também.

/** XML de um evento da nota guardado no banco (cancelamento, carta de correção). */
export type NfeStoredEvent = {
  /** 110111 cancelamento, 110110 carta de correção. */
  tipo: number;
  seq: number;
  protocolo: string | null;
  /** Data e hora do registro do evento. */
  data: string | null;
  xml: string;
};

export const EVENTO_CANCELAMENTO = 110111;
export const EVENTO_CARTA_CORRECAO = 110110;

export type NfeXmlSummary = {
  /** Dia da emissão (AAAA-MM-DD), como está no dhEmi, no horário do emitente. */
  emitidaEm: string | null;
  destinatario: string | null;
  /** CNPJ ou CPF do destinatário, só números. */
  documento: string | null;
  valor: number | null;
  /** O item leva o grupo IBSCBS (CST e cClassTrib da reforma). */
  ibsCbs: boolean;
  /** O item leva o grupo gTribSN: alíquota de IBS e CBS do Simples (NT 2026.005). */
  simplesIbsCbs: boolean;
};

const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return m ? m[1] : null;
};

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** O que a tela e a relação do contador precisam, tirado do próprio XML. */
export function summarizeNfeXml(xml: string | null | undefined): NfeXmlSummary {
  if (!xml) {
    return { emitidaEm: null, destinatario: null, documento: null, valor: null, ibsCbs: false, simplesIbsCbs: false };
  }
  const dhEmi = tag(xml, "dhEmi");
  const dest = xml.match(/<dest>([\s\S]*?)<\/dest>/)?.[1] ?? "";
  const nome = tag(dest, "xNome");
  const total = xml.match(/<ICMSTot>([\s\S]*?)<\/ICMSTot>/)?.[1] ?? "";
  const vNF = tag(total, "vNF");
  return {
    emitidaEm: dhEmi && /^\d{4}-\d{2}-\d{2}/.test(dhEmi) ? dhEmi.slice(0, 10) : null,
    destinatario: nome ? unescapeXml(nome) : null,
    documento: tag(dest, "CNPJ") ?? tag(dest, "CPF"),
    valor: vNF != null && vNF !== "" ? Number(vNF) : null,
    ibsCbs: /<IBSCBS>/.test(xml),
    simplesIbsCbs: /<gTribSN>/.test(xml),
  };
}

/** Primeiro dia em que a nota do Simples precisa levar a alíquota de IBS e
 *  CBS (gTribSN): Ato Conjunto RFB/CGIBS nº 7/2026, conforme a Brasil NFe. */
export const SIMPLES_IBS_CBS_DESDE = "2027-03-01";

/** Nota que sai sem a alíquota do Simples numa data em que ela já é exigida. */
export function lacksSimplesIbsCbs(s: NfeXmlSummary): boolean {
  return !!s.emitidaEm && s.emitidaEm >= SIMPLES_IBS_CBS_DESDE && !s.simplesIbsCbs;
}

/** Eventos que a nota precisa ter guardados para o pacote ficar completo. */
export function missingEvents(
  inv: { status: string; correction_seq?: number | null; events?: NfeStoredEvent[] | null },
): boolean {
  const events = inv.events ?? [];
  if (inv.status === "cancelada" && !events.some((e) => e.tipo === EVENTO_CANCELAMENTO)) return true;
  const cartas = events.filter((e) => e.tipo === EVENTO_CARTA_CORRECAO).length;
  return cartas < (inv.correction_seq ?? 0);
}

/** Eventos da resposta do BuscarEventos (com a Chave, o XML vem junto). */
export function eventsFromBrasilNfe(
  resp: { Eventos?: { TipoEvento?: number; NumeroSequencial?: number; NuProtocolo?: string | null; DtEvento?: string | null; Base64Xml?: string | null }[] | null },
  decode: (b64: string) => string,
): NfeStoredEvent[] {
  return (resp.Eventos ?? [])
    .filter((e) => (e.TipoEvento === EVENTO_CANCELAMENTO || e.TipoEvento === EVENTO_CARTA_CORRECAO) && e.Base64Xml)
    .map((e) => ({
      tipo: e.TipoEvento!,
      seq: e.NumeroSequencial ?? 1,
      protocolo: e.NuProtocolo ?? null,
      data: e.DtEvento ?? null,
      xml: decode(e.Base64Xml!),
    }));
}

/** Arquivos da nota no pacote, com o conteúdo. A nota cancelada vai com o
 *  XML dela e o do cancelamento, na mesma pasta: o contador precisa dos dois. */
export function archiveFiles(inv: { status: string; chave: string; xml: string; events?: NfeStoredEvent[] | null }) {
  const folder = inv.status === "cancelada" ? "canceladas" : "autorizadas";
  const files = [{ path: `${folder}/NFe${inv.chave}.xml`, content: inv.xml }];
  for (const e of inv.events ?? []) {
    if (e.tipo === EVENTO_CANCELAMENTO) {
      files.push({ path: `${folder}/NFe${inv.chave}-cancelamento.xml`, content: e.xml });
    } else if (e.tipo === EVENTO_CARTA_CORRECAO) {
      files.push({ path: `${folder}/NFe${inv.chave}-carta-correcao-${e.seq}.xml`, content: e.xml });
    }
  }
  return files;
}
