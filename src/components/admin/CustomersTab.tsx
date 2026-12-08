import { useState, useEffect, useMemo, useRef, useDeferredValue } from "react";
import { useNavigate } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Search, Eye, Users, Plus, Loader2, ClipboardList, Pencil, Trash2, FileSpreadsheet } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { isValidCnpj, maskCnpj } from "@/lib/cnpj";
import { isValidCpf, maskCpf } from "@/lib/cpf";
import { lookupCep } from "@/lib/cep";
import { adminApi, type AdminCustomerRow, type CustomerOrderRow } from "@/services/admin-api";
import { normalize } from "@/lib/normalize";
import { CustomerImportDialog } from "@/components/admin/CustomerImportDialog";
import { PRICE_MODELS, priceModelLabel } from "@/lib/price-models";

const PREFILL_KEY = "admin-new-order-customer";

const normalizePhone = (value: string) => value.replace(/\D/g, "");

/** A tabela desenha de 100 em 100: mil linhas de uma vez travavam a digitação na busca. */
const PAGE_SIZE = 100;

/** Mais recente primeiro, como vem do servidor. */
const byCreatedDesc = (a: AdminCustomerRow, b: AdminCustomerRow) => b.created_at.localeCompare(a.created_at);

const maskCep = (value: string) => {
  const digits = value.replace(/\D/g, "").slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
};

export function CustomersTab({ active = true }: { active?: boolean } = {}) {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [customers, setCustomers] = useState<AdminCustomerRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<AdminCustomerRow | null>(null);
  const [orders, setOrders] = useState<CustomerOrderRow[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editing, setEditing] = useState<AdminCustomerRow | null>(null);
  const [formName, setFormName] = useState("");
  const [formPhone, setFormPhone] = useState("");
  const [formType, setFormType] = useState<"PF" | "PJ">("PF");
  const [formCnpj, setFormCnpj] = useState("");
  const [formCpf, setFormCpf] = useState("");
  const [formIe, setFormIe] = useState("");
  const [formIeIndicator, setFormIeIndicator] = useState<"" | "1" | "2" | "9">("");
  const [formLegalName, setFormLegalName] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const [formPriceModel, setFormPriceModel] = useState("");
  const [formEmail, setFormEmail] = useState("");
  const [formSaving, setFormSaving] = useState(false);

  // Address fields
  const [formStreet, setFormStreet] = useState("");
  const [formNumber, setFormNumber] = useState("");
  const [formNeighborhood, setFormNeighborhood] = useState("");
  const [formCity, setFormCity] = useState("Santo André");
  const [formState, setFormState] = useState("SP");
  const [formZip, setFormZip] = useState("");
  const [formIbge, setFormIbge] = useState("");
  const [cepLoading, setCepLoading] = useState(false);
  const [formComplement, setFormComplement] = useState("");
  const [formReference, setFormReference] = useState("");

  // Duplicate address warning
  const [duplicateWarning, setDuplicateWarning] = useState<{ name: string; street: string; number: string; complement?: string; customerId: string } | null>(null);
  const [forceCreate, setForceCreate] = useState(false);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<AdminCustomerRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  // Hora do último carregamento: ao voltar para a aba, busca só quem mudou
  // depois disso. Volta 5 minutos para cobrir relógio adiantado.
  const lastFetchRef = useRef<number>(0);

  const fetchCustomers = async () => {
    setLoading(true);
    const startedAt = Date.now();
    try {
      const data = await adminApi.listCustomers();
      setCustomers(data ?? []);
      lastFetchRef.current = startedAt;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao carregar clientes";
      toast({ title: "Erro", description: message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  /** Troca na lista os clientes que vieram do servidor e acrescenta os novos. */
  const mergeCustomers = (rows: AdminCustomerRow[]) => {
    if (!rows.length) return;
    const fresh = new Map(rows.map((c) => [c.id, c]));
    setCustomers((prev) => {
      const kept = prev.map((c) => fresh.get(c.id) ?? c);
      const known = new Set(prev.map((c) => c.id));
      const added = rows.filter((c) => !known.has(c.id));
      return added.length ? [...added, ...kept].sort(byCreatedDesc) : kept;
    });
  };

  const refreshCustomers = async (ids: string[]) => {
    try {
      mergeCustomers(await adminApi.listCustomers({ ids }));
    } catch {
      fetchCustomers();
    }
  };

  const refreshChanged = async () => {
    if (!lastFetchRef.current) return;
    const startedAt = Date.now();
    try {
      const rows = await adminApi.listCustomers({
        changedSince: new Date(lastFetchRef.current - 5 * 60_000).toISOString(),
      });
      mergeCustomers(rows ?? []);
      lastFetchRef.current = startedAt;
    } catch { /* fica a lista que já está na tela */ }
  };

  useEffect(() => { fetchCustomers(); }, []);

  // A aba fica montada ao trocar de aba; ao voltar, só o que mudou.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) refreshChanged();
    wasActive.current = active;
  }, [active]);

  // Texto de busca de cada cliente, montado uma vez por carregamento e não a
  // cada tecla.
  const searchIndex = useMemo(() => customers.map((c) => ({
    c,
    text: [
      c.name, c.legal_name, c.phone, c.email,
      ...(c.addresses ?? []).flatMap((a) => [a.street, a.neighborhood]),
    ].map((v) => normalize(v || "")).join("\u0001"),
    cnpj: c.cnpj || "",
  })), [customers]);

  const deferredSearch = useDeferredValue(search);
  const filtered = useMemo(() => {
    if (!deferredSearch) return customers;
    const s = normalize(deferredSearch);
    return searchIndex.filter((x) => x.text.includes(s) || x.cnpj.includes(s)).map((x) => x.c);
  }, [customers, searchIndex, deferredSearch]);

  useEffect(() => { setVisibleCount(PAGE_SIZE); }, [deferredSearch]);
  const visible = filtered.length > visibleCount ? filtered.slice(0, visibleCount) : filtered;

  const getPrimaryAddress = (c: AdminCustomerRow) =>
    c.addresses?.find((a) => a.is_primary) ?? c.addresses?.[0] ?? null;

  const openDetail = async (c: AdminCustomerRow) => {
    setSelected(c);
    setOrdersLoading(true);
    try {
      const data = await adminApi.getCustomerOrders(c.id);
      setOrders(data ?? []);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao carregar histórico";
      toast({ title: "Erro", description: message, variant: "destructive" });
      setOrders([]);
    } finally {
      setOrdersLoading(false);
    }
  };

  const clearAddressFields = () => {
    setFormStreet(""); setFormNumber(""); setFormNeighborhood("");
    setFormCity("Santo André"); setFormState("SP");
    setFormZip(""); setFormIbge(""); setFormComplement(""); setFormReference("");
  };

  // CEP completo preenche cidade, estado e o código IBGE (exigido na NF-e).
  // Rua e bairro só entram se estiverem vazios, para não apagar o que foi digitado.
  const handleZipChange = async (value: string) => {
    const masked = maskCep(value);
    setFormZip(masked);
    setFormIbge("");
    if (masked.replace(/\D/g, "").length !== 8) return;
    setCepLoading(true);
    const found = await lookupCep(masked);
    setCepLoading(false);
    if (!found) {
      toast({ title: "CEP não encontrado", description: "Confira o número ou preencha o endereço à mão.", variant: "destructive" });
      return;
    }
    setFormIbge(found.ibge);
    if (found.city) setFormCity(found.city);
    if (found.state) setFormState(found.state);
    setFormStreet((prev) => prev.trim() ? prev : found.street);
    setFormNeighborhood((prev) => prev.trim() ? prev : found.neighborhood);
  };

  const openCreate = () => {
    setEditing(null); setFormName(""); setFormPhone("");
    setFormType("PF"); setFormCnpj(""); setFormEmail("");
    setFormCpf(""); setFormIe(""); setFormIeIndicator("");
    setFormLegalName(""); setFormNotes(""); setFormPriceModel("");
    clearAddressFields();
    setDuplicateWarning(null); setForceCreate(false);
    setFormOpen(true);
  };

  const openEdit = (c: AdminCustomerRow) => {
    setEditing(c);
    setFormName(c.name); setFormPhone(c.phone ?? "");
    setFormType(c.type); setFormCnpj(c.cnpj ?? ""); setFormEmail(c.email ?? "");
    setFormCpf(maskCpf(c.cpf ?? "")); setFormIe(c.ie ?? "");
    setFormIeIndicator(c.ie_indicator ? (String(c.ie_indicator) as "1" | "2" | "9") : "");
    setFormLegalName(c.legal_name ?? ""); setFormNotes(c.notes ?? ""); setFormPriceModel(c.price_model ?? "");
    const addr = getPrimaryAddress(c);
    if (addr) {
      setFormStreet(addr.street); setFormNumber(addr.number);
      setFormNeighborhood(addr.neighborhood); setFormCity(addr.city || "Santo André");
      setFormState(addr.state || "SP"); setFormZip(maskCep(addr.zip ?? "")); setFormIbge(addr.ibge_code ?? "");
      setFormComplement(addr.complement ?? ""); setFormReference(addr.reference ?? "");
    } else { clearAddressFields(); }
    setDuplicateWarning(null); setForceCreate(false);
    setFormOpen(true);
    setSelected(null);
  };

  const handleSave = async () => {
    if (!formStreet.trim() || !formNumber.trim() || !formNeighborhood.trim()) {
      toast({ title: "Dados obrigatórios", description: "Preencha o endereço completo (rua, número e bairro).", variant: "destructive" });
      return;
    }
    if (formType === "PJ") {
      if (!formCnpj.trim()) { toast({ title: "CNPJ obrigatório", variant: "destructive" }); return; }
      if (!isValidCnpj(formCnpj)) { toast({ title: "CNPJ inválido", variant: "destructive" }); return; }
      if (formIeIndicator === "1" && !formIe.replace(/\D/g, "")) {
        toast({ title: "Inscrição estadual obrigatória", description: "Cliente contribuinte de ICMS precisa da inscrição estadual.", variant: "destructive" });
        return;
      }
    }
    if (formType === "PF" && formCpf.trim() && !isValidCpf(formCpf)) {
      toast({ title: "CPF inválido", variant: "destructive" });
      return;
    }

    // Duplicate address check (skip if forceCreate or editing same address)
    if (!forceCreate) {
      try {
        const dup = await adminApi.checkDuplicateAddress(
          formStreet.trim(), formNumber.trim(), formComplement.trim(), editing?.id
        );
        if (dup && dup.customers) {
          setDuplicateWarning({
            name: dup.customers.name,
            street: formStreet.trim(),
            number: formNumber.trim(),
            complement: formComplement.trim() || undefined,
            customerId: dup.customer_id,
          });
          return;
        }
      } catch { /* proceed if check fails */ }
    }

    setFormSaving(true);
    try {
      // Cadastro antigo com CEP e sem código IBGE ganha o código ao salvar.
      let ibge = formIbge;
      const zipDigits = formZip.replace(/\D/g, "");
      if (!ibge && zipDigits.length === 8) ibge = (await lookupCep(zipDigits))?.ibge ?? "";

      const saved = await adminApi.saveCustomer({
        id: editing?.id,
        name: formName.trim() || "Sem nome",
        phone: normalizePhone(formPhone) || "",
        type: formType,
        cnpj: formType === "PJ" ? formCnpj : null,
        cpf: formType === "PF" ? formCpf.replace(/\D/g, "") || null : null,
        ie: formType === "PJ" ? formIe.replace(/\D/g, "") || null : null,
        ie_indicator: formType === "PJ" && formIeIndicator ? (Number(formIeIndicator) as 1 | 2 | 9) : null,
        legal_name: formLegalName.trim() || null,
        notes: formNotes.trim() || null,
        price_model: formPriceModel || null,
        email: formEmail.trim() || null,
        address: {
          street: formStreet.trim(), number: formNumber.trim(),
          neighborhood: formNeighborhood.trim(),
          city: formCity.trim() || "Santo André", state: formState.trim() || "SP",
          complement: formComplement.trim() || null,
          zip: zipDigits || null,
          ibge_code: ibge || null,
          reference: formReference.trim() || null,
        },
      });
      toast({ title: editing ? "Cliente atualizado com sucesso." : "Cliente cadastrado!" });
      setFormOpen(false);
      setDuplicateWarning(null); setForceCreate(false);
      if (saved?.id) refreshCustomers([saved.id]); else fetchCustomers();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao salvar cliente";
      toast({ title: "Erro", description: message, variant: "destructive" });
    } finally {
      setFormSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await adminApi.deleteCustomer(deleteTarget.id);
      toast({ title: "Cliente excluído com sucesso." });
      const removedId = deleteTarget.id;
      setCustomers((prev) => prev.filter((c) => c.id !== removedId));
      setDeleteTarget(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Erro ao excluir cliente";
      toast({ title: "Erro", description: message, variant: "destructive" });
    } finally {
      setDeleting(false);
    }
  };

  const handleViewDuplicate = () => {
    if (!duplicateWarning) return;
    const c = customers.find((x) => x.id === duplicateWarning.customerId);
    if (c) { setFormOpen(false); setDuplicateWarning(null); openDetail(c); }
  };

  const handleForceCreate = () => {
    setForceCreate(true);
    setDuplicateWarning(null);
    // Re-trigger save
    setTimeout(() => handleSave(), 50);
  };

  const handleCreateOrderShortcut = (customer: AdminCustomerRow) => {
    localStorage.setItem(PREFILL_KEY, JSON.stringify(customer));
    navigate("/admin?tab=new-order");
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input placeholder="Buscar por nome, telefone, CNPJ, email ou rua..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" />
        </div>
        <Badge variant="secondary"><Users className="h-3 w-3 mr-1" />{filtered.length}</Badge>
        <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}><FileSpreadsheet className="h-4 w-4 mr-1" /> Importar planilha</Button>
        <Button size="sm" onClick={openCreate}><Plus className="h-4 w-4 mr-1" /> Novo cliente</Button>
      </div>

      <CustomerImportDialog open={importOpen} onOpenChange={setImportOpen} onImported={fetchCustomers} />

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nome</TableHead>
                <TableHead>Telefone</TableHead>
                <TableHead className="hidden md:table-cell">Tipo</TableHead>
                <TableHead className="hidden md:table-cell">CNPJ</TableHead>
                <TableHead className="hidden md:table-cell">Email</TableHead>
                <TableHead className="hidden md:table-cell">Cadastro</TableHead>
                <TableHead className="text-right">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground">Carregando...</TableCell></TableRow>
              ) : filtered.length === 0 ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-muted-foreground">Nenhum cliente encontrado.</TableCell></TableRow>
              ) : visible.map((c) => (
                <TableRow key={c.id}>
                  <TableCell>
                    <span className="font-medium">{c.name}</span>
                    {(() => {
                      const addr = getPrimaryAddress(c);
                      return addr ? (
                        <p className="text-xs text-muted-foreground mt-0.5">{addr.street}, {addr.number} — {addr.neighborhood}</p>
                      ) : null;
                    })()}
                  </TableCell>
                  <TableCell className="text-sm">{c.phone ?? "—"}</TableCell>
                  <TableCell className="hidden md:table-cell"><Badge variant="outline">{c.type}</Badge></TableCell>
                  <TableCell className="hidden md:table-cell text-xs">{c.cnpj ?? "—"}</TableCell>
                  <TableCell className="hidden md:table-cell text-xs">{c.email ?? "—"}</TableCell>
                  <TableCell className="hidden md:table-cell text-xs">{format(new Date(c.created_at), "dd/MM/yy")}</TableCell>
                  <TableCell className="text-right space-x-1">
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openDetail(c)} title="Ver detalhes">
                      <Eye className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(c)} title="Editar">
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 text-red-600 hover:text-red-700 hover:bg-red-50" onClick={() => setDeleteTarget(c)} title="Excluir">
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!loading && filtered.length > visible.length && (
            <div className="flex items-center justify-center gap-3 border-t p-3 text-sm text-muted-foreground">
              <span>Mostrando {visible.length} de {filtered.length}</span>
              <Button size="sm" variant="outline" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                Mostrar mais {Math.min(PAGE_SIZE, filtered.length - visible.length)}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Detail dialog */}
      <Dialog open={!!selected} onOpenChange={() => setSelected(null)}>
        <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{selected?.name}</DialogTitle></DialogHeader>
          {selected && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-2">
                <p><strong>Telefone:</strong> {selected.phone ?? "—"}</p>
                <p><strong>Tipo:</strong> {selected.type}</p>
                {selected.cnpj && <p><strong>CNPJ:</strong> {selected.cnpj}</p>}
                {selected.cpf && <p><strong>CPF:</strong> {maskCpf(selected.cpf)}</p>}
                {selected.ie && <p><strong>Inscrição estadual:</strong> {selected.ie}</p>}
                {selected.legal_name && <p className="col-span-2"><strong>Razão social:</strong> {selected.legal_name}</p>}
                {priceModelLabel(selected.price_model) && <p><strong>Modelo de preço:</strong> {priceModelLabel(selected.price_model)}</p>}
                {selected.notes && <p className="col-span-2 whitespace-pre-line"><strong>Observações:</strong> {selected.notes}</p>}
                {selected.email && <p><strong>Email:</strong> {selected.email}</p>}
                <p><strong>Cadastro:</strong> {format(new Date(selected.created_at), "dd/MM/yyyy HH:mm")}</p>
              </div>
              {(() => {
                const addr = getPrimaryAddress(selected);
                if (!addr) return null;
                return (
                  <div className="border-t pt-3">
                    <h4 className="font-semibold mb-1">Endereço principal</h4>
                    <p>{addr.street}, {addr.number} - {addr.neighborhood}</p>
                    <p>{addr.city}/{addr.state}{addr.zip ? ` - CEP: ${addr.zip}` : ""}</p>
                    {addr.complement && <p>Complemento: {addr.complement}</p>}
                    {addr.reference && <p>Referência: {addr.reference}</p>}
                  </div>
                );
              })()}
              <div className="flex gap-2 flex-wrap">
                <Button size="sm" variant="outline" onClick={() => openEdit(selected)}>Editar cliente</Button>
                <Button size="sm" onClick={() => handleCreateOrderShortcut(selected)}>
                  <ClipboardList className="h-4 w-4 mr-1" /> Criar pedido para este cliente
                </Button>
              </div>
              <div className="border-t pt-3">
                <h4 className="font-semibold mb-2">Histórico de pedidos</h4>
                {ordersLoading ? (
                  <p className="text-muted-foreground">Carregando...</p>
                ) : orders.length === 0 ? (
                  <p className="text-muted-foreground">Nenhum pedido.</p>
                ) : (
                  <div className="space-y-2">
                    {orders.map((o) => (
                      <div key={o.id} className="border rounded p-2">
                        <div className="flex justify-between text-xs">
                          <span className="font-mono">{o.id.slice(0, 8)}</span>
                          <Badge variant="outline" className="text-xs">{o.status}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">{o.order_items.map((i) => `${i.products?.name} x${i.qty}`).join(", ")}</p>
                        <p className="text-xs text-muted-foreground">{format(new Date(o.created_at), "dd/MM/yy HH:mm")} • {o.channel}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir cliente</AlertDialogTitle>
            <AlertDialogDescription>
              Tem certeza que deseja excluir o cliente <strong>{deleteTarget?.name}</strong>?
              <br />Esta ação não pode ser desfeita.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : null}
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Create/Edit dialog */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-w-md max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{editing ? "Editar cliente" : "Novo cliente"}</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="text-sm font-medium">Nome</label>
              <Input value={formName} onChange={(e) => setFormName(e.target.value)} maxLength={100} />
            </div>
            <div>
              <label className="text-sm font-medium">Telefone</label>
              <Input value={formPhone} onChange={(e) => setFormPhone(e.target.value)} type="tel" maxLength={20} />
            </div>
            <div>
              <label className="text-sm font-medium">Tipo</label>
              <Select value={formType} onValueChange={(v) => setFormType(v as "PF" | "PJ")}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="PF">Pessoa Física</SelectItem>
                  <SelectItem value="PJ">Pessoa Jurídica</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {formType === "PF" && (
              <div>
                <label className="text-sm font-medium">CPF</label>
                <Input value={formCpf} onChange={(e) => setFormCpf(maskCpf(e.target.value))} maxLength={14} placeholder="000.000.000-00" />
                <p className="text-xs text-muted-foreground mt-1">Necessário para emitir nota fiscal.</p>
              </div>
            )}
            {formType === "PJ" && (
              <>
                <div>
                  <label className="text-sm font-medium">CNPJ *</label>
                  <Input value={formCnpj} onChange={(e) => setFormCnpj(maskCnpj(e.target.value))} maxLength={18} />
                </div>
                <div>
                  <label className="text-sm font-medium">Razão social</label>
                  <Input value={formLegalName} onChange={(e) => setFormLegalName(e.target.value)} maxLength={150} />
                  <p className="text-xs text-muted-foreground mt-1">Vai na nota fiscal. O campo Nome fica com o nome que a equipe usa.</p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-sm font-medium">Situação no ICMS</label>
                    <Select value={formIeIndicator || "none"} onValueChange={(v) => setFormIeIndicator(v === "none" ? "" : (v as "1" | "2" | "9"))}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Não informado</SelectItem>
                        <SelectItem value="1">Contribuinte</SelectItem>
                        <SelectItem value="2">Isento</SelectItem>
                        <SelectItem value="9">Não contribuinte</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <label className="text-sm font-medium">Inscrição estadual{formIeIndicator === "1" ? " *" : ""}</label>
                    <Input value={formIe} onChange={(e) => setFormIe(e.target.value.replace(/[^\d.\-/]/g, ""))} maxLength={20} />
                  </div>
                </div>
              </>
            )}
            <div>
              <label className="text-sm font-medium">Email</label>
              <Input value={formEmail} onChange={(e) => setFormEmail(e.target.value)} type="email" maxLength={100} />
            </div>

            <div>
              <label className="text-sm font-medium">Modelo de preço padrão</label>
              <Select value={formPriceModel || "none"} onValueChange={(v) => setFormPriceModel(v === "none" ? "" : v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Sem padrão (segue o atendimento)</SelectItem>
                  {PRICE_MODELS.map((m) => <SelectItem key={m.key} value={m.key}>{m.label}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground mt-1">No Novo pedido, o preço já vem neste modelo. Dá para trocar no pedido.</p>
            </div>

            <div>
              <label className="text-sm font-medium">Observações</label>
              <Textarea value={formNotes} onChange={(e) => setFormNotes(e.target.value)} rows={3} maxLength={2000} placeholder="Vasilhame emprestado, dia de fechamento, enviar nota em toda compra..." />
            </div>

            {/* Address fields */}
            <div className="border-t pt-3 mt-3">
              <p className="text-sm font-semibold mb-2">Endereço *</p>
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2">
                    <label className="text-sm font-medium">Rua *</label>
                    <Input value={formStreet} onChange={(e) => { setFormStreet(e.target.value); setDuplicateWarning(null); setForceCreate(false); }} maxLength={200} />
                  </div>
                  <div>
                    <label className="text-sm font-medium">Nº *</label>
                    <Input value={formNumber} onChange={(e) => { setFormNumber(e.target.value); setDuplicateWarning(null); setForceCreate(false); }} maxLength={20} />
                  </div>
                </div>
                <div>
                  <label className="text-sm font-medium">Bairro *</label>
                  <Input value={formNeighborhood} onChange={(e) => setFormNeighborhood(e.target.value)} maxLength={100} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-sm font-medium">Cidade</label>
                    <Input value={formCity} onChange={(e) => setFormCity(e.target.value)} maxLength={100} />
                  </div>
                  <div>
                    <label className="text-sm font-medium">Estado</label>
                    <Input value={formState} onChange={(e) => setFormState(e.target.value)} maxLength={2} />
                  </div>
                </div>
                <div>
                  <label className="text-sm font-medium flex items-center gap-1">
                    CEP {cepLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                  </label>
                  <Input value={formZip} onChange={(e) => handleZipChange(e.target.value)} maxLength={9} placeholder="00000-000" />
                  <p className="text-xs text-muted-foreground mt-1">Necessário para emitir nota fiscal. Preenche a cidade sozinho.</p>
                </div>
                <div>
                  <label className="text-sm font-medium">Complemento</label>
                  <Input value={formComplement} onChange={(e) => setFormComplement(e.target.value)} maxLength={200} />
                </div>
                <div>
                  <label className="text-sm font-medium">Ponto de referência</label>
                  <Input value={formReference} onChange={(e) => setFormReference(e.target.value)} maxLength={200} />
                </div>
              </div>
            </div>

            {/* Duplicate address warning */}
            {duplicateWarning && (
              <div className="rounded-md border border-red-300 bg-red-50 p-3 space-y-2">
                <p className="text-sm text-red-700 font-medium">
                  Já existe um cliente cadastrado neste endereço e complemento:
                </p>
                <p className="text-sm text-red-600">
                  {duplicateWarning.name} — {duplicateWarning.street}, {duplicateWarning.number}{duplicateWarning.complement ? `, ${duplicateWarning.complement}` : ""}
                </p>
                <p className="text-xs text-red-500">Verifique se é o mesmo cliente antes de continuar.</p>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={handleViewDuplicate}>Ver cliente existente</Button>
                  <Button size="sm" variant="destructive" onClick={handleForceCreate}>Cadastrar mesmo assim</Button>
                </div>
              </div>
            )}

            <Button className="w-full" onClick={handleSave} disabled={formSaving}>
              {formSaving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
              {editing ? "Salvar alterações" : "Cadastrar cliente"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
