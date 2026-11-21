import { useInstallPrompt } from './shellOverlays.js';

import Button from '../../components/Button.jsx';

// The iOS Share button (square with an arrow), as Safari draws it.
const ShareIcon = () => (
  <svg className="install-prompt-share" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M12 3v12M8 7l4-4 4 4M7 11H5.5v9.5h13V11H17"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

function Steps({ mode }) {
  if (mode === 'ios') {
    return (
      <ol className="install-prompt-steps">
        <li>
          Touchez le bouton <b>Partager</b> <ShareIcon /> de Safari.
        </li>
        <li>
          Choisissez <b>« Sur l’écran d’accueil »</b>, puis <b>Ajouter</b>.
        </li>
      </ol>
    );
  }
  return (
    <ol className="install-prompt-steps">
      <li>
        Ouvrez le <b>menu du navigateur</b>.
      </li>
      <li>
        Choisissez <b>« Installer l’application »</b> ou <b>« Ajouter à l’écran d’accueil »</b>.
      </li>
    </ol>
  );
}

// Suggests installing the game as an app on a phone's first visit (engine/ui/install-prompt.js
// opens it and handles the data-install clicks).
export default function InstallPrompt() {
  const { open, mode } = useInstallPrompt();
  if (!open) {
    return null;
  }
  const native = mode === 'native';
  return (
    <div id="install-prompt" className="install-prompt">
      <div className="install-prompt-scrim" data-install="later" />
      <div className="install-prompt-card" role="dialog" aria-modal="true" aria-labelledby="install-prompt-title">
        <img className="install-prompt-icon" src="/icons/icon-192.png" alt="" width="64" height="64" />
        <p className="kicker">Application</p>
        <h2 className="section-title" id="install-prompt-title">
          Installez Résonance
        </h2>
        <p className="install-prompt-text">
          Ajoutez le jeu à votre écran d’accueil : il s’ouvre en plein écran, comme une vraie application, et se lance
          plus vite.
        </p>
        {native ? null : <Steps mode={mode} />}
        <div className="install-prompt-actions">
          <Button variant="primary" data-install="ok">
            {native ? 'Installer' : 'Compris'}
          </Button>
          {native ? (
            <Button variant="ghost" data-install="later">
              Plus tard
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
