import { mountExtensionPage } from '@fyso/panel';
import { Collaboration } from './Collaboration';
import es from './locales/es.json';
import en from './locales/en.json';
import './style.css';
void mountExtensionPage(Collaboration, { es, en });
