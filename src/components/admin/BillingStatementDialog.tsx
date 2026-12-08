import { useEffect, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FileText } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import type { AdminOrderRow } from "@/services/admin-api";
import { brl, buildStatement, dayBR, printStatement, qtyLabel } from "@/lib/billing-statement";

/** Demonstrativo de cobrança dos pedidos marcados na lista. */
export function BillingStatementDialog({
  orders, open, onOpenChange,
}: {
  orders: AdminOrderRow[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { toast } = useToast();
  const st = useMemo(() => buildStatement(orders), [orders]);
  const [customer, setCustomer] = useState("");
  const [title, setTitle] = useState("");

  useEffect(() => {
    if (!open) return;
    setCustomer(st.customerName);
    setTitle(st.title);
  }, [open, st]);

  const blocked = st.problems.length > 0;

  const generate = () => {
    if (!customer.trim()) {
      toast({ title: "Preencha o nome do cliente", variant: "destructive" });
      return;
    }
    if (!printStatement(st, customer.trim(), title.trim() || st.title)) {
      toast({ title: "O navegador bloqueou a janela", description: "Permita pop-ups do painel e tente de novo.", variant: "destructive" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Demonstrativo de cobrança</DialogTitle>
          <DialogDescription>
            Uma linha por entrega dos pedidos marcados, com o total e os dados do Pix.
          </DialogDescription>
        </DialogHeader>

        {blocked ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm space-y-1">
            {st.problems.map((p) => <p key={p}>{p}</p>)}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Cliente (como sai no demonstrativo)</Label>
              <Input value={customer} onChange={(e) => setCustomer(e.target.value)} placeholder="Ex.: Casa da Aliança | Gran Plaza" />
            </div>
            <div className="space-y-1">
              <Label>Título</Label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>

            <div className="rounded-md border text-sm">
              {st.lines.map((l, i) => (
                <div key={i} className="flex items-center justify-between gap-2 px-3 py-2 border-b last:border-b-0">
                  <span>{dayBR(l.day)}</span>
                  <span className="flex-1 text-muted-foreground truncate">
                    {l.qty != null ? `${qtyLabel(l.qty, l.product)}${st.singleProduct ? "" : ` · ${l.product}`}` : l.product}
                  </span>
                  <span className="tabular-nums">{brl(l.subtotal)}</span>
                </div>
              ))}
              <div className="flex justify-between px-3 py-2 bg-muted font-semibold">
                <span>Total a pagar</span>
                <span className="tabular-nums">{brl(st.total)}</span>
              </div>
            </div>

            {st.cancelled > 0 && (
              <p className="text-xs text-muted-foreground">
                {st.cancelled} pedido{st.cancelled !== 1 ? "s" : ""} cancelado{st.cancelled !== 1 ? "s ficaram" : " ficou"} de fora.
              </p>
            )}

            <Button className="w-full" onClick={generate}>
              <FileText className="h-4 w-4 mr-2" /> Gerar PDF
            </Button>
            <p className="text-xs text-muted-foreground text-center">
              Abre a impressão: escolha "Salvar como PDF" para mandar ao cliente.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
