import { useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CheckCircle2, CircleAlert, Loader2, Save } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { adminApi, type FiscalSettings } from "@/services/admin-api";
import { formatMoney, monthLabel, parseMoney, simplesMonths } from "@/lib/simples-months";

const ANEXOS: { value: NonNullable<FiscalSettings["simples_anexo"]>; label: string }[] = [
  { value: "I", label: "Anexo I: comércio" },
  { value: "II", label: "Anexo II: indústria" },
  { value: "III", label: "Anexo III: serviços" },
  { value: "IV", label: "Anexo IV: serviços" },
  { value: "V", label: "Anexo V: serviços" },
];

/** O que o contador passa para a nota de 2027: anexo do Simples e receita dos
 *  12 meses. O Matheus ou o financeiro preenchem; a Moza repassa para a Brasil NFe. */
export function AccountantDataForm() {
  const { toast } = useToast();
  const months = useMemo(() => simplesMonths(), []);
  const [saved, setSaved] = useState<FiscalSettings | null>(null);
  const [anexo, setAnexo] = useState<FiscalSettings["simples_anexo"]>(null);
  const [inicio, setInicio] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fill = (s: FiscalSettings) => {
    setSaved(s);
    setAnexo(s.simples_anexo);
    setInicio(s.inicio_atividade ?? "");
    setValues(Object.fromEntries(Object.entries(s.receitas ?? {}).map(([m, v]) => [m, formatMoney(v)])));
  };

  useEffect(() => {
    adminApi.getFiscalSettings()
      .then(fill)
      .catch((err) => setError(err instanceof Error ? err.message : "Não foi possível carregar os dados."))
      .finally(() => setLoading(false));
  }, []);

  const missing = useMemo(() => {
    const list: string[] = [];
    if (!saved?.simples_anexo) list.push("o anexo");
    const empty = months.filter((m) => saved?.receitas?.[m] == null);
    if (empty.length) list.push(empty.length === 1 ? `a receita de ${monthLabel(empty[0])}` : `a receita de ${empty.length} meses`);
    return list;
  }, [saved, months]);

  const save = async () => {
    const receitas: Record<string, number> = { ...(saved?.receitas ?? {}) };
    const invalid: string[] = [];
    for (const m of months) {
      const text = values[m] ?? "";
      if (!text.trim()) {
        delete receitas[m];
        continue;
      }
      const n = parseMoney(text);
      if (n === null) invalid.push(monthLabel(m));
      else receitas[m] = n;
    }
    if (invalid.length) {
      toast({ title: "Confira o valor", description: `Não entendi a receita de ${invalid.join(", ")}. Escreva como 13.959,40.`, variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      fill(await adminApi.saveFiscalSettings({ simples_anexo: anexo, inicio_atividade: inicio || null, receitas }));
      toast({ title: "Dados salvos", description: "A Moza repassa para a Brasil NFe." });
    } catch (err) {
      toast({ title: "Não foi possível salvar", description: err instanceof Error ? err.message : undefined, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> Carregando...
      </div>
    );
  }
  if (error) return <Card><CardContent className="p-6 text-sm text-destructive">{error}</CardContent></Card>;

  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <h2 className="text-lg font-semibold">Dados do contador</h2>
        <p className="text-sm text-muted-foreground">
          A partir de 2027, a nota fiscal do Simples Nacional leva a alíquota de IBS e CBS, calculada com o anexo e a receita dos últimos 12 meses.
          Preencha com o que o contador passar. A Moza repassa para o sistema de notas.
        </p>
      </div>

      <Card className={missing.length ? "border-amber-500/50 bg-amber-50/50" : "border-emerald-500/40 bg-emerald-50/50"}>
        <CardContent className="p-4 flex gap-3 text-sm">
          {missing.length ? (
            <>
              <CircleAlert className="h-5 w-5 text-amber-600 shrink-0" />
              <p>Falta {missing.join(" e ")}.</p>
            </>
          ) : (
            <>
              <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />
              <p>Tudo preenchido.</p>
            </>
          )}
          {saved?.updated_by && saved.updated_at && (
            <p className="ml-auto text-xs text-muted-foreground whitespace-nowrap">
              Salvo por {saved.updated_by} em {new Date(saved.updated_at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" })}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="anexo">Anexo do Simples Nacional</Label>
              <Select value={anexo ?? ""} onValueChange={(v) => setAnexo(v as FiscalSettings["simples_anexo"])}>
                <SelectTrigger id="anexo"><SelectValue placeholder="Escolha o anexo" /></SelectTrigger>
                <SelectContent>
                  {ANEXOS.map((a) => <SelectItem key={a.value} value={a.value}>{a.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Venda de água, gelo e carvão costuma ser o Anexo I. Confirme com o contador.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="inicio">Início de atividade</Label>
              <Input id="inicio" type="date" value={inicio} onChange={(e) => setInicio(e.target.value)} />
              <p className="text-xs text-muted-foreground">Só se a empresa (CNPJ) tem menos de 14 meses.</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Receita bruta de cada mês</Label>
            <p className="text-xs text-muted-foreground">
              O valor que o contador declarou no Simples (PGDAS) em cada mês, com todas as vendas, com e sem nota. Mês sem venda: 0.
            </p>
            <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 pt-1">
              {months.map((m) => (
                <div key={m} className="space-y-1">
                  <Label htmlFor={`receita-${m}`} className="text-xs font-normal text-muted-foreground">{monthLabel(m)}</Label>
                  <Input
                    id={`receita-${m}`}
                    inputMode="decimal"
                    placeholder="R$ 0,00"
                    value={values[m] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [m]: e.target.value }))}
                  />
                </div>
              ))}
            </div>
          </div>

          <Button onClick={save} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
            Salvar
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
