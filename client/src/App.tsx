import { Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import { ToastProvider } from './contexts/ToastContext';
import { ThemeProvider } from './contexts/ThemeContext';
import ProtectedRoute from './components/ProtectedRoute';
import Layout from './components/Layout';
import { lazyPage } from './lib/lazyPage';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
const CustomersPage = lazyPage(() => import('./pages/CustomersPage'));
const AskPage = lazyPage(() => import('./pages/AskPage'));
const CustomerDetailPage = lazyPage(() => import('./pages/CustomerDetailPage'));
const SuppliersPage = lazyPage(() => import('./pages/SuppliersPage'));
const SupplierDetailPage = lazyPage(() => import('./pages/SupplierDetailPage'));
const InvoicesPage = lazyPage(() => import('./pages/InvoicesPage'));
const InvoiceFormPage = lazyPage(() => import('./pages/InvoiceFormPage'));
const InvoiceDetailPage = lazyPage(() => import('./pages/InvoiceDetailPage'));
const OrdersPage = lazyPage(() => import('./pages/OrdersPage'));
const OrderFormPage = lazyPage(() => import('./pages/OrderFormPage'));
const OrderDetailPage = lazyPage(() => import('./pages/OrderDetailPage'));
const OrderConfirmationPage = lazyPage(() => import('./pages/OrderConfirmationPage'));
const PurchaseOrderPage = lazyPage(() => import('./pages/PurchaseOrderPage'));
const DeclarationPage = lazyPage(() => import('./pages/DeclarationPage'));
const PackingListPage = lazyPage(() => import('./pages/PackingListPage'));
const TripleWDetailsPage = lazyPage(() => import('./pages/TripleWDetailsPage'));
const ArchivePage = lazyPage(() => import('./pages/ArchivePage'));
const InvoiceDocumentPage = lazyPage(() => import('./pages/InvoiceDocumentPage'));
const ShipmentsPage = lazyPage(() => import('./pages/ShipmentsPage'));
const ShipmentFormPage = lazyPage(() => import('./pages/ShipmentFormPage'));
const ShipmentDetailPage = lazyPage(() => import('./pages/ShipmentDetailPage'));
const InventoryPage = lazyPage(() => import('./pages/InventoryPage'));
const ProductionPage = lazyPage(() => import('./pages/ProductionPage'));
const InvoiceGeneratorPage = lazyPage(() => import('./pages/InvoiceGeneratorPage'));
const AdminUsersPage = lazyPage(() => import('./pages/AdminUsersPage'));
const NcoDetailPage = lazyPage(() => import('./pages/NcoDetailPage'));
import AcceptInvitePage from './pages/AcceptInvitePage';
const NotFoundPage = lazyPage(() => import('./pages/NotFoundPage'));
const OperationsPage = lazyPage(() => import('./pages/OperationsPage'));
const NonCommercialOperationsPage = lazyPage(() => import('./pages/NonCommercialOperationsPage'));
const TechnologyOperationsPage = lazyPage(() => import('./pages/TechnologyOperationsPage'));
const TechnologyOperationDetailPage = lazyPage(() => import('./pages/TechnologyOperationDetailPage'));
const PurchaseOperationsPage = lazyPage(() => import('./pages/PurchaseOperationsPage'));
const PurchaseOperationDetailPage = lazyPage(() => import('./pages/PurchaseOperationDetailPage'));
const OperationDetailPage = lazyPage(() => import('./pages/OperationDetailPage'));
const OperationFormPage = lazyPage(() => import('./pages/OperationFormPage'));
const AnalyticsPage = lazyPage(() => import('./pages/AnalyticsPage'));
const SettingsPage = lazyPage(() => import('./pages/SettingsPage'));
const SupplierInvoicesPage = lazyPage(() => import('./pages/SupplierInvoicesPage'));
const WorkingCapitalPage = lazyPage(() => import('./pages/WorkingCapitalPage'));
const ProductDetailPage = lazyPage(() => import('./pages/ProductDetailPage'));

export default function App() {
  return (
    <AuthProvider>
      <ThemeProvider>
      <ToastProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/accept-invite" element={<AcceptInvitePage />} />
          <Route element={<ProtectedRoute />}>
            <Route element={<Layout />}>
              <Route path="/" element={<Navigate to="/dashboard" replace />} />
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/customers" element={<CustomersPage />} />
              <Route path="/customers/:id" element={<CustomerDetailPage />} />
              <Route path="/suppliers" element={<SuppliersPage />} />
              <Route path="/suppliers/:id" element={<SupplierDetailPage />} />
              <Route path="/invoices" element={<InvoicesPage />} />
              <Route path="/invoices/new" element={<InvoiceFormPage />} />
              <Route path="/invoices/generate" element={<InvoiceGeneratorPage />} />
              <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
              <Route path="/invoices/:id/edit" element={<InvoiceFormPage />} />
              <Route path="/orders" element={<OrdersPage />} />
              <Route path="/orders/new" element={<OrderFormPage />} />
              <Route path="/orders/:id" element={<OrderDetailPage />} />
              <Route path="/orders/:id/edit" element={<OrderFormPage />} />
              <Route path="/order-confirmations/new" element={<OrderConfirmationPage />} />
              <Route path="/order-confirmations/:id" element={<OrderConfirmationPage />} />
              <Route path="/proforma-invoices/new" element={<OrderConfirmationPage key="pi-new" proforma />} />
              <Route path="/proforma-invoices/:id" element={<OrderConfirmationPage key="pi" proforma />} />
              <Route path="/purchase-orders/new" element={<PurchaseOrderPage />} />
              <Route path="/purchase-orders/:id" element={<PurchaseOrderPage />} />
              <Route path="/declarations/new" element={<DeclarationPage />} />
              <Route path="/declarations/:id" element={<DeclarationPage />} />
              <Route path="/packing-lists/new" element={<PackingListPage />} />
              <Route path="/packing-lists/:id" element={<PackingListPage />} />
              <Route path="/triplew" element={<TripleWDetailsPage />} />
              <Route path="/archive" element={<ArchivePage />} />
              <Route path="/ask" element={<AskPage />} />
              <Route path="/invoices/documents/new" element={<InvoiceDocumentPage />} />
              <Route path="/invoices/documents/:id" element={<InvoiceDocumentPage />} />
              <Route path="/shipments" element={<ShipmentsPage />} />
              <Route path="/shipments/new" element={<ShipmentFormPage />} />
              <Route path="/shipments/:id" element={<ShipmentDetailPage />} />
              <Route path="/shipments/:id/edit" element={<ShipmentFormPage />} />
              <Route path="/inventory" element={<InventoryPage />} />
              <Route path="/inventory/products/:id" element={<ProductDetailPage />} />
              <Route path="/production" element={<ProductionPage />} />
              <Route path="/products" element={<Navigate to="/inventory" replace />} />
              <Route path="/operations" element={<OperationsPage />} />
              <Route path="/non-commercial-operations" element={<NonCommercialOperationsPage />} />
              <Route path="/non-commercial-operations/:id" element={<NcoDetailPage />} />
              <Route path="/technology-operations" element={<TechnologyOperationsPage />} />
              <Route path="/technology-operations/:id" element={<TechnologyOperationDetailPage />} />
              <Route path="/purchase-operations" element={<PurchaseOperationsPage />} />
              <Route path="/purchase-operations/:id" element={<PurchaseOperationDetailPage />} />
              <Route path="/operations/new" element={<OperationFormPage />} />
              <Route path="/operations/:id" element={<OperationDetailPage />} />
              <Route path="/analytics" element={<AnalyticsPage />} />
              <Route path="/supplier-invoices" element={<SupplierInvoicesPage />} />
              <Route path="/working-capital" element={<WorkingCapitalPage />} />
              <Route path="/demo-expenses" element={<Navigate to="/supplier-invoices" replace />} />
              <Route path="/sales-activities" element={<Navigate to="/supplier-invoices" replace />} />
              <Route path="/packaging" element={<Navigate to="/inventory" replace />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/admin/users" element={<AdminUsersPage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Route>
        </Routes>
      </ToastProvider>
      </ThemeProvider>
    </AuthProvider>
  );
}
