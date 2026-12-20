/** Upload instructions for WoW Forever's built-in Blizzard combat log. */
export function InstructionsForever() {
  const code = "bg-muted px-1.5 py-0.5 rounded text-xs break-all";
  return (
    <div>
      <h3 className="font-medium mb-2">Upload Instructions</h3>
      <ol className="list-decimal list-inside space-y-3 text-muted-foreground">
        <li>
          Turn on <strong className="text-foreground">Advanced Combat Logging</strong> in{" "}
          <strong className="text-foreground">Options &gt; System &gt; Network</strong>.
        </li>
        <li>
          Inside the dungeon or raid, type <code className={code}>/combatlog</code> to start recording.
        </li>
        <li>
          After the run, upload <code className={code}>&lt;WoW Folder&gt;/Logs/WoWCombatLog.txt</code>.
        </li>
        <li>Delete the file after uploading.</li>
      </ol>
    </div>
  );
}
