import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import './sportsbook.css';
// Shared panel/table/hint styles. Bookings and the Binary Trader use these
// classes too, so they can't live in the lazy Accounting chunk: opening
// Bookings first used to render it with no panel, flex rows or table styles.
import './accounting.css';
import './polish.css';

createRoot(document.getElementById('root')).render(<App />);
