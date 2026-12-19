import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertTriangle, Download, FileCode2, Loader2, RefreshCw } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { adminApi, type ArchivedInvoice } from "@/services/admin-api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PeriodFilter } from "@/components/admin/PeriodFilter";
import { AccountantDataForm } from "@/components/admin/AccountantDataForm";
import { makePeriod, periodRange, type PeriodValue } from "@/lib/period";
import { buildZip } from "@/lib/zip";
import { archiveCsv, dateBR, formatDoc } from "@/lib/invoice-archive";

/** Notas por chamada ao baixar o pacote (cada XML tem uns 8 KB). */
const BATCH = 150;

const brl = (v: number | null) => (v ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Aba Notas: o XML das notas para o contador e os dados que ele passa. */
export function InvoicesTab() {
  return (
    <Tabs defaultValue="xml">
      <TabsList className="mb-4">
        <TabsTrigger value="xml">XML das notas</TabsTrigger>
        <TabsTrigger value="contador">Dados do contador</TabsTrigger>
      </TabsList>
      <TabsContent value="xml"><XmlArchive /></TabsContent>
      <TabsContent value="contador"><AccountantDataForm /></TabsContent>
    </Tabs>
  );
}

/** Todas as NF-e emitidas, com o XML para mandar ao contador. */
function XmlArchive() {
  const { toast } = useToast();
  const [period, setPeriod] = useState<PeriodValue>(() => makePeriod("year"));
  const range = periodRange(period);
  const [notes, setNotes] = useState<ArchivedInvoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setNotes(await adminApi.listArchivedInvoices(range.from, range.to));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível carregar as notas.");
    } finally {
      setLoading(false);
    }
  }, [range.from, range.to]);

  useEffect(() => { load(); }, [load]);

  const summary = useMemo(() => {
    const ok = notes.filter((n) => n.status === "autorizada");
    return {
      autorizadas: ok.length,
      valor: ok.reduce((s, n) => s + (n.valor ?? 0), 0),
      canceladas: notes.length - ok.length,
      semSimples: notes.filter((n) => n.status === "autorizada" && n.falta_simples_ibs_cbs).length,
    };
  }, [notes]);

  const downloadAll = async () => {
    if (!notes.length) return;
    const files: { path: string; content: string }[] = [];
    const missing: string[] = [];
    try {
      for (let i = 0; i < notes.length; i += BATCH) {
        setProgress(`Preparando ${Math.min(i + BATCH, notes.length)} de ${notes.length} notas...`);
        const part = await adminApi.getArchiveFiles(notes.slice(i, i + BATCH).map((n) => n.id));
        files.push(...part.files);
        missing.push(...part.missing);
      }
      files.push({ path: "relacao-das-notas.csv", content: archiveCsv(notes) });
      const name = range.from || range.to
        ? `XML-NFe-Disk-Agua-Araujo-${dateBR(range.from ?? notes[0].emitida_em).replace(/\//g, "-")}-a-${dateBR(range.to ?? notes[notes.length - 1].emitida_em).replace(/\//g, "-")}.zip`
        : "XML-NFe-Disk-Agua-Araujo-todas.zip";
      download(new Blob([buildZip(files)], { type: "application/zip" }), name);
      if (missing.length) {
        toast({ title: "Pacote baixado com pendência", description: missing.join(" "), variant: "destructive" });
      } else {
        toast({ title: "Pacote baixado", description: `${notes.length} notas no arquivo ${name}.` });
      }
      // Os XMLs de cancelamento buscados agora ficam guardados: atualiza o aviso.
      if (notes.some((n) => n.eventos_pendentes)) load();
    } catch (err) {
      toast({ title: "Não foi possível montar o pacote", description: err instanceof Error ? err.message : undefined, variant: "destructive" });
    } finally {
      setProgress(null);
    }
  };

  const downloadOne = async (n: ArchivedInvoice) => {
    try {
      const f = await adminApi.getInvoiceFile(n.id, "xml");
      download(new Blob([f.content ?? ""], { type: "application/xml" }), f.filename);
    } catch (err) {
      toast({ title: "Não foi possível baixar o XML", description: err instanceof Error ? err.message : undefined, variant: "destructive" });
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Notas fiscais emitidas</h2>
        <p className="text-sm text-muted-foreground">
          XML de cada NF-e para mandar ao contador. O pacote leva as autorizadas, as canceladas com o XML do cancelamento e uma planilha com a relação das notas.
        </p>
      </div>

      <div className="flex items-center gap-2 flex-wrap justify-between">
        <PeriodFilter value={period} onChange={setPeriod} allLabel="Período: Todas as notas" minYear={2026} />
        <div className="flex items-center gap-2">
          <Button variant="outline" size="icon" onClick={load} disabled={loading} title="Recarregar">
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          <Button onClick={downloadAll} disabled={loading || !notes.length || !!progress}>
            {progress ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            Baixar XMLs (.zip)
          </Button>
        </div>
      </div>

      {progress && <p className="text-sm text-muted-foreground">{progress}</p>}

      {summary.semSimples > 0 && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardContent className="p-4 flex gap-3 text-sm">
            <AlertTriangle className="h-5 w-5 text-destructive shrink-0" />
            <p>
              {summary.semSimples === 1 ? "1 nota saiu" : `${summary.semSimples} notas saíram`} sem a alíquota de IBS e CBS do Simples Nacional,
              obrigatória desde 01/03/2027. Confira o anexo e a receita dos 12 meses na Brasil NFe (Configurações › Alíquota de IBS e CBS do Simples) e fale com o contador.
            </p>
          </CardContent>
        </Card>
      )}

      {error ? (
        <Card><CardContent className="p-6 text-sm text-destructive">{error}</CardContent></Card>
      ) : loading ? (
        <div className="flex items-center justify-center py-12 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> Carregando notas...
        </div>
      ) : !notes.length ? (
        <Card><CardContent className="p-6 text-sm text-muted-foreground">Nenhuma nota emitida neste período.</CardContent></Card>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {summary.autorizadas} {summary.autorizadas === 1 ? "autorizada" : "autorizadas"} ({brl(summary.valor)})
            {summary.canceladas > 0 && ` · ${summary.canceladas} ${summary.canceladas === 1 ? "cancelada" : "canceladas"}`}
          </p>
          <Card>
            <CardContent className="p-0 overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Nº</TableHead>
                    <TableHead>Emissão</TableHead>
                    <TableHead>Destinatário</TableHead>
                    <TableHead className="text-right">Valor</TableHead>
                    <TableHead>Situação</TableHead>
                    <TableHead className="text-right">XML</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {notes.map((n) => (
                    <TableRow key={n.id}>
                      <TableCell className="whitespace-nowrap font-medium">
                        {n.numero}
                        <span className="text-xs text-muted-foreground"> / {n.serie}</span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{dateBR(n.emitida_em)}</TableCell>
                      <TableCell className="min-w-[180px]">
                        <div>{n.destinatario}</div>
                        <div className="text-xs text-muted-foreground">{formatDoc(n.documento)}</div>
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">{brl(n.valor)}</TableCell>
                      <TableCell>
                        {n.status === "cancelada" ? (
                          <Badge variant="outline" className="text-xs border-destructive/40 text-destructive">Cancelada</Badge>
                        ) : (
                          <Badge variant="outline" className="text-xs border-emerald-500/40 text-emerald-700">Autorizada</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button variant="ghost" size="sm" onClick={() => downloadOne(n)} disabled={!n.tem_xml} title="Baixar o XML desta nota">
                          <FileCode2 className="h-4 w-4" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
