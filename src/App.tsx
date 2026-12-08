import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { CartProvider } from "@/contexts/CartContext";
import { AuthProvider } from "@/hooks/use-auth";
import { queryClient } from "@/integrations/react-query";
import Index from "./pages/Index";
// A home vem no pacote principal; as outras páginas (e o painel) só baixam
// quando abertas, então o cliente do site não carrega o painel e vice-versa.
const OrderPage = lazy(() => import("./pages/OrderPage"));
const Catalogo = lazy(() => import("./pages/Catalogo"));
const PedidoEmpresa = lazy(() => import("./pages/PedidoEmpresa"));
const Loja = lazy(() => import("./pages/Loja"));
const Privacidade = lazy(() => import("./pages/Privacidade"));
const Termos = lazy(() => import("./pages/Termos"));
const AdminLogin = lazy(() => import("./pages/AdminLogin"));
const Admin = lazy(() => import("./pages/Admin"));
const NotFound = lazy(() => import("./pages/NotFound"));

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <AuthProvider>
        <CartProvider>
          <Toaster />
          <Sonner />
          <BrowserRouter>
            <Suspense fallback={<div className="min-h-screen" />}>
            <Routes>
              <Route path="/" element={<Index />} />
              <Route path="/pedido" element={<OrderPage />} />
              <Route path="/catalogo" element={<Catalogo />} />
              <Route path="/pedido-empresa" element={<PedidoEmpresa />} />
              <Route path="/loja" element={<Loja />} />
              <Route path="/privacidade" element={<Privacidade />} />
              <Route path="/termos" element={<Termos />} />
              <Route path="/admin/login" element={<AdminLogin />} />
              <Route path="/admin" element={<Admin />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
            </Suspense>
          </BrowserRouter>
        </CartProvider>
      </AuthProvider>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
