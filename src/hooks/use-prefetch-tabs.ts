// Adianta só o código das abas, que fica no cache do navegador. Os dados não:
// cada aba busca os seus ao abrir, e o que vinha antes (todos os clientes com
// endereços) era baixado e nunca usado.
export function usePrefetchTabs() {
  const prefetchOrders = () => {
    void import("@/components/admin/OrdersTab");
  };

  const prefetchCustomers = () => {
    void import("@/components/admin/CustomersTab");
    void import("@/components/admin/NewOrderTab");
    void import("@/components/admin/ReceivablesTab");
  };

  const prefetchProducts = () => {
    void import("@/components/admin/ProductsTab");
  };

  return { prefetchOrders, prefetchCustomers, prefetchProducts };
}
