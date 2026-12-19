-- XML dos eventos da nota (cancelamento e carta de correção), dezembro de 2026.
-- O contador precisa, além do XML da nota, do XML do cancelamento de cada nota
-- cancelada. Fica no banco, como o XML da nota, para entrar no backup diário.
-- Cada item: {"tipo": 110111, "seq": 1, "protocolo": "...", "data": "...", "xml": "..."}.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS events jsonb NOT NULL DEFAULT '[]'::jsonb;
