import { ApolloProvider } from "@apollo/client/react";
import { Toaster } from "src/components/ui/toaster";
import { getClient } from "src/core/client";
import { ThemeProvider } from "@/components/theme-provider";
import { ConfigLoader } from "@/components/config-loader";
import { SystemStatusGate } from "@/components/system-status-gate";
import { PluginLoader } from "@/components/plugin-loader";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SaveIndicatorProvider } from "@/hooks/save-indicator";
import { ShortcutProvider } from "@/components/shortcut-provider";
import { useLibraryRestore } from "@/hooks/use-library-restore";
import { SceneActivityEffectsContext } from "@/components/player/scene-activity-context";
import { SceneActivityEffects } from "@/components/player/scene-activity-effects";

function LibraryRestore() {
  useLibraryRestore();
  return null;
}

export function App() {
  return (
    <ApolloProvider client={getClient()}>
      <SceneActivityEffectsContext.Provider value={SceneActivityEffects}>
        <LibraryRestore />
        <ThemeProvider>
          <TooltipProvider>
            <ShortcutProvider>
              <SystemStatusGate>
                {/* SaveIndicatorProvider wraps ConfigLoader so the mutating
                  hooks (useConfigureUISetting / useConfigureInterface) that
                  fire from anywhere inside the router can register their
                  promises with the floating save indicator. */}
                <SaveIndicatorProvider>
                  <ConfigLoader>
                    <PluginLoader />
                    <Toaster />
                  </ConfigLoader>
                </SaveIndicatorProvider>
              </SystemStatusGate>
            </ShortcutProvider>
          </TooltipProvider>
        </ThemeProvider>
      </SceneActivityEffectsContext.Provider>
    </ApolloProvider>
  );
}
