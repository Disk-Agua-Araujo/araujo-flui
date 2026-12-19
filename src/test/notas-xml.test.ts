import { describe, it, expect } from "vitest";
import {
  archiveFiles, eventsFromBrasilNfe, lacksSimplesIbsCbs, missingEvents, summarizeNfeXml,
} from "../../supabase/functions/_shared/nfe-archive";
import { buildZip, crc32 } from "@/lib/zip";
import { archiveCsv } from "@/lib/invoice-archive";

const nota = (opts: { dhEmi?: string; tribSN?: boolean } = {}) => `<?xml version="1.0"?><nfeProc versao="4.00"><NFe><infNFe>
<ide><dhEmi>${opts.dhEmi ?? "2026-12-18T10:05:00-03:00"}</dhEmi></ide>
<dest><CNPJ>12345678000190</CNPJ><xNome>PADARIA S&amp;A LTDA</xNome><enderDest><xMun>SANTO ANDRE</xMun></enderDest></dest>
<det nItem="1"><imposto><IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib>${opts.tribSN ? "<gTribSN><pIBSSN>0.50</pIBSSN></gTribSN>" : ""}</IBSCBS></imposto></det>
<total><ICMSTot><vProd>72.00</vProd><vNF>72.00</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`;

describe("Arquivo das notas para o contador", () => {
  it("lê emissão, destinatário, valor e os grupos da reforma do XML", () => {
    const s = summarizeNfeXml(nota());
    expect(s).toEqual({
      emitidaEm: "2026-12-18", destinatario: "PADARIA S&A LTDA", documento: "12345678000190",
      valor: 72, ibsCbs: true, simplesIbsCbs: false,
    });
  });

  it("só cobra a alíquota do Simples nas notas a partir de 01/03/2027", () => {
    expect(lacksSimplesIbsCbs(summarizeNfeXml(nota()))).toBe(false);
    expect(lacksSimplesIbsCbs(summarizeNfeXml(nota({ dhEmi: "2027-02-28T09:00:00-03:00" })))).toBe(false);
    expect(lacksSimplesIbsCbs(summarizeNfeXml(nota({ dhEmi: "2027-03-01T09:00:00-03:00" })))).toBe(true);
    expect(lacksSimplesIbsCbs(summarizeNfeXml(nota({ dhEmi: "2027-03-01T09:00:00-03:00", tribSN: true })))).toBe(false);
  });

  it("nota cancelada sem o XML do cancelamento fica pendente", () => {
    expect(missingEvents({ status: "autorizada", events: [] })).toBe(false);
    expect(missingEvents({ status: "cancelada", events: [] })).toBe(true);
    expect(missingEvents({ status: "cancelada", events: [{ tipo: 110111, seq: 1, protocolo: "1", data: null, xml: "<x/>" }] })).toBe(false);
    expect(missingEvents({ status: "autorizada", correction_seq: 1, events: [] })).toBe(true);
  });

  it("guarda só cancelamento e carta de correção da resposta da Brasil NFe", () => {
    const events = eventsFromBrasilNfe({
      Eventos: [
        { TipoEvento: 110111, NumeroSequencial: 1, NuProtocolo: "135", DtEvento: "2026-12-09T10:00:00-03:00", Base64Xml: btoa("<cancelamento/>") },
        { TipoEvento: 210210, NumeroSequencial: 1, Base64Xml: btoa("<ciencia/>") },
        { TipoEvento: 110110, NumeroSequencial: 2, Base64Xml: null },
      ],
    }, atob);
    expect(events).toEqual([{ tipo: 110111, seq: 1, protocolo: "135", data: "2026-12-09T10:00:00-03:00", xml: "<cancelamento/>" }]);
  });

  it("nota cancelada vai com o XML dela e o do cancelamento na pasta canceladas", () => {
    const files = archiveFiles({
      status: "cancelada", chave: "3526", xml: "<nota/>",
      events: [{ tipo: 110111, seq: 1, protocolo: "1", data: null, xml: "<canc/>" }],
    });
    expect(files).toEqual([
      { path: "canceladas/NFe3526.xml", content: "<nota/>" },
      { path: "canceladas/NFe3526-cancelamento.xml", content: "<canc/>" },
    ]);
    expect(archiveFiles({ status: "autorizada", chave: "3527", xml: "<n/>" })[0].path).toBe("autorizadas/NFe3527.xml");
  });

  it("monta um ZIP com assinatura, CRC e diretório central", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const zip = buildZip([{ path: "autorizadas/NFe1.xml", content: "<a/>" }, { path: "b.csv", content: "x" }]);
    const view = new DataView(zip.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const end = zip.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 10, true)).toBe(2);
  });

  it("relação em CSV abre no Excel com acento e chave inteira", () => {
    const csv = archiveCsv([{
      id: "1", status: "cancelada", numero: 7, serie: 2, chave: "35261261181417000192550020000000071000000070",
      emitida_em: "2026-10-21", cancelada_em: null, destinatario: "PADARIA; SÃO JOSÉ", documento: "12345678000190",
      valor: 1234.5, tem_xml: true, eventos_pendentes: false, ibs_cbs: true, simples_ibs_cbs: false, falta_simples_ibs_cbs: false,
    }]);
    expect(csv.startsWith("﻿Número;Série;Emissão")).toBe(true);
    expect(csv).toContain('7;2;21/10/2026;Cancelada;"PADARIA; SÃO JOSÉ";12.345.678/0001-90;1234,50;"=""35261261181417000192550020000000071000000070"""');
  });
});
