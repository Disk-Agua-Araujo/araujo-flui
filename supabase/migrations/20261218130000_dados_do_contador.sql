-- Dados do contador para a nota de 2027 (dezembro de 2026).
-- A partir de 2027 a NF-e do Simples Nacional leva a alíquota de IBS e CBS
-- (NT 2026.005), que a Brasil NFe calcula pelo anexo do Simples e pela
-- receita bruta dos 12 meses. O Matheus ou o financeiro preenchem aqui o que
-- o contador passar, e a Moza repassa para o painel da Brasil NFe.
CREATE TABLE IF NOT EXISTS public.fiscal_settings (
  -- Linha única.
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Anexo do Simples Nacional: I, II, III, IV ou V.
  simples_anexo text CHECK (simples_anexo IN ('I', 'II', 'III', 'IV', 'V')),
  -- Só quando a empresa tem menos de 14 meses.
  inicio_atividade date,
  -- Receita bruta de cada mês, como declarada no PGDAS: {"2026-11": 13959.40}.
  receitas jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.fiscal_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Só a edge function (service_role) lê e escreve.
ALTER TABLE public.fiscal_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fiscal_settings FROM anon, authenticated;
