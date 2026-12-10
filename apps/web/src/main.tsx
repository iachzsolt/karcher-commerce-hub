import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App.tsx'
import AuthGate from './components/AuthGate.tsx'
import { InventoryRefreshProvider } from './context/InventoryRefreshContext'
import { GlobalInventoryRefreshIndicator } from './components/GlobalInventoryRefreshIndicator.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      <InventoryRefreshProvider>
        <BrowserRouter>
          <GlobalInventoryRefreshIndicator />
          <App />
        </BrowserRouter>
      </InventoryRefreshProvider>
    </AuthGate>
  </StrictMode>,
)
