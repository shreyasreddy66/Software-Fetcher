import React from 'react';
import ReactDOM from 'react-dom/client';
import { defineCustomElements } from '@esri/calcite-components/loader';
import '@esri/calcite-components/main.css';
import App from './App.jsx';
import './styles.css';

defineCustomElements();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
