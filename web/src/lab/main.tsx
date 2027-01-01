import { createRoot } from 'react-dom/client';
import { LabShell } from './LabShell.tsx';
import { Workspace } from './Workspace.tsx';
import './lab.css';

if (location.search || location.hash) history.replaceState(null, '', location.pathname);
createRoot(document.getElementById('root')!).render(<LabShell workspace={Workspace} />);
