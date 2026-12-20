import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { AlertCircle, Link2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/Card/Card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/Alert/Alert";
import { importWclReport } from "@/upload/wclImport";

/** Paste a public Warcraft Logs report link (or code) and import it as a log. */
export function WarcraftLogsImport({ unlistedLog }: { unlistedLog: boolean }) {
  const navigate = useNavigate();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const input = link.trim();
    if (!input || busy) return;
    setBusy(true);
    setError(null);
    setMessage("Reading the report from Warcraft Logs...");
    try {
      const res = await importWclReport(input, {
        unlisted: unlistedLog,
        onProgress: (text) => setMessage(text),
      });
      navigate(`/logs/${res.log_id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed. Try again.");
      setMessage("");
      setBusy(false);
    }
  };

  return (
    <Card className="p-6 space-y-4" id="warcraft-logs">
      <div>
        <h2 className="font-semibold flex items-center gap-2">
          <Link2 className="h-4 w-4 text-muted-foreground" />
          Import from Warcraft Logs
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          Paste a public report link or code from forever.warcraftlogs.com. You do not need to download the log file.
        </p>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Import Failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <form onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row">
        <input
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="https://forever.warcraftlogs.com/reports/AbCd1234..."
          aria-label="Warcraft Logs report link or code"
          className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy}
        />
        <Button type="submit" disabled={busy || !link.trim()} className="shrink-0">
          {busy ? (
            <>
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              Importing...
            </>
          ) : (
            "Import Report"
          )}
        </Button>
      </form>
      {busy && message && <p className="text-sm text-muted-foreground">{message}</p>}
      <p className="text-xs text-muted-foreground">
        Only public reports can be imported. Boss fights and wipes are included. The import uses the same Visibility setting as the upload.
      </p>
    </Card>
  );
}
