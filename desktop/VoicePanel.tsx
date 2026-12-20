import {
  allowsPreviewTunnel,
  AuthTerminalOperateScope,
  type DesktopBridge,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { requestMicrophone } from "~/speech/requestMicrophone";
import { createVoiceCall, type CallState } from "./voiceCall";

export function VoicePanel({
  environmentId,
  voice,
}: {
  environmentId: EnvironmentId;
  voice: NonNullable<DesktopBridge["voice"]>;
}) {
  const environment = useEnvironment(environmentId);
  const permitted =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    environment?.connection.phase === "connected" &&
    environment.serverConfig != null &&
    allowsPreviewTunnel(environment.serverConfig);
  const dialog = useRef<HTMLDialogElement>(null);
  const call = useRef<ReturnType<typeof createVoiceCall> | null>(null);
  const [state, setState] = useState<CallState | "checking" | "authorize" | "ready">("checking");
  const [fingerprint, setFingerprint] = useState("");
  const active = state === "listening" || state === "muted" || state === "connecting";

  useEffect(() => {
    const end = () => call.current?.stop();
    window.addEventListener("pagehide", end);
    return () => {
      window.removeEventListener("pagehide", end);
      end();
    };
  }, [permitted]);

  if (!permitted) return null;
  async function check(action: "status" | "pair") {
    setState("checking");
    const reply = await voice({ environmentId, action }).catch(() => null);
    if (reply?.state === "authorize") {
      setFingerprint(reply.fingerprint);
      setState("authorize");
    } else {
      setState(reply?.state === "ready" ? "ready" : "failed");
    }
  }

  function start() {
    call.current = createVoiceCall(
      environmentId,
      voice,
      (signal) => requestMicrophone("", signal),
      setState,
    );
    void call.current.start();
  }

  const button = "rounded-md border px-3 py-1.5 hover:bg-muted disabled:opacity-50";
  return (
    <>
      <button
        type="button"
        className="shrink-0 rounded px-2 py-1 text-xs hover:bg-muted"
        onClick={() => {
          dialog.current?.showModal();
          void check("status");
        }}
      >
        T3 Voice
      </button>
      <dialog
        ref={dialog}
        onClose={() => call.current?.stop()}
        aria-label="T3 Voice"
        className="m-auto w-96 max-w-[90vw] rounded-xl border bg-background p-5 text-sm text-foreground shadow-xl backdrop:bg-black/40"
      >
        <h2 className="mb-3 text-base font-semibold">T3 Voice</h2>
        <div role="status" className="mb-4 whitespace-normal">
          {state === "checking" && "Vérification…"}
          {state === "authorize" && (
            <>
              <p>
                Dans un terminal privé du serveur de cet environnement, exécutez cette commande puis
                confirmez ici.
              </p>
              <code className="mt-2 block select-all break-all rounded bg-muted p-2">
                t3-voice pair --desktop {fingerprint}
              </code>
            </>
          )}
          {state === "ready" &&
            "La voix peut piloter les projets de cet environnement. Le micro s’active au démarrage."}
          {state === "connecting" && "Connexion…"}
          {state === "listening" && "Micro actif · À l’écoute"}
          {state === "muted" && "Micro coupé"}
          {state === "ended" && "Conversation terminée."}
          {state === "failed" &&
            "Échec de la connexion. Vérifiez le micro, le tunnel et le service T3 Voice sur le port 8787."}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {state === "authorize" && (
            <button className={button} onClick={() => void check("pair")}>
              Confirmer
            </button>
          )}
          {state === "failed" && (
            <button className={button} onClick={() => void check("status")}>
              Réessayer
            </button>
          )}
          {(state === "ready" || state === "ended") && (
            <button className={button} onClick={start}>
              Parler
            </button>
          )}
          {(state === "listening" || state === "muted") && (
            <button
              className={button}
              onClick={() => void call.current?.mute(state === "listening")}
            >
              {state === "muted" ? "Réactiver le micro" : "Couper le micro"}
            </button>
          )}
          <button
            className={button}
            onClick={() => {
              call.current?.stop();
              dialog.current?.close();
            }}
          >
            {active ? "Terminer" : "Fermer"}
          </button>
        </div>
      </dialog>
    </>
  );
}
