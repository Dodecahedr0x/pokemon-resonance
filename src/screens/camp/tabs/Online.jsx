import { useEffect } from 'react';
import { ONLINE, onlineConnect } from '../../../engine/modes/online-battle.js';
import { squad } from '../../../engine/team/team.js';
import { POKEMON } from '../../../engine/pokemon/pokemon.js';

import Button from '../../../components/Button.jsx';
import CardHeader from '../../../components/CardHeader.jsx';

const STATUS = {
  off: 'Connexion…',
  connecting: 'Connexion…',
  waking: 'Réveil du serveur… (jusqu’à 30 secondes)',
  lost: 'Connexion perdue. Nouvelle tentative…',
};

// Camp › En ligne: the lobby (players online with the same game version) and the challenge in progress.
// Clicks are handled by the engine (modes/online-battle.js); this tab only shows ONLINE.
export default function Online() {
  // Opening the Camp on this tab connects too; after a lost connection the engine's retries take over
  // (the tab is rebuilt on every change, so connecting here each time would skip their back-off).
  useEffect(() => {
    if (ONLINE.status === 'off') {
      onlineConnect();
    }
  }, []);
  const team = squad.slice(0, 4);
  return (
    <section className="card camp-online">
      <CardHeader
        icon="user"
        title="Combats en ligne"
        count={ONLINE.status === 'on' ? `${ONLINE.players.length} en ligne` : undefined}
      />
      <p className="v4-ps-n">Affrontez un autre dresseur avec votre équipe actuelle.</p>
      <p className="camp-online-team">
        {team.length ? `Votre équipe : ${team.map(id => POKEMON[id].n).join(', ')}` : 'Composez d’abord une équipe.'}
      </p>
      {ONLINE.status !== 'on' ? (
        <p className="camp-online-status" role="status">
          {STATUS[ONLINE.status]}{' '}
          {ONLINE.status === 'lost' ? (
            <Button size="small" data-online="retry">
              Réessayer
            </Button>
          ) : null}
        </p>
      ) : null}
      {ONLINE.incoming ? (
        <div className="camp-online-challenge" role="alert">
          <b className="camp-online-challenge-text">{ONLINE.incoming.name} vous défie !</b>
          <span className="camp-online-challenge-actions">
            <Button size="small" variant="primary" data-online="accept" disabled={!team.length}>
              Accepter
            </Button>
            <Button size="small" data-online="decline">
              Refuser
            </Button>
          </span>
        </div>
      ) : null}
      {ONLINE.outgoing ? (
        <div className="camp-online-challenge">
          <span className="camp-online-challenge-text">En attente de la réponse de {ONLINE.outgoing.name}…</span>
          <Button size="small" data-online="cancel">
            Annuler
          </Button>
        </div>
      ) : null}
      {ONLINE.status === 'on' ? (
        ONLINE.players.length ? (
          <ul className="camp-online-list">
            {ONLINE.players.map(p => (
              <li key={p.id} className="camp-online-player">
                <span className="camp-online-name">{p.name}</span>
                {p.busy ? (
                  <em className="camp-online-busy">en combat</em>
                ) : (
                  <Button
                    size="small"
                    variant="primary"
                    data-online-challenge={p.id}
                    disabled={!team.length || !!ONLINE.outgoing}
                  >
                    Défier
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="camp-online-empty">Personne d’autre n’est en ligne pour le moment.</p>
        )
      ) : null}
    </section>
  );
}
