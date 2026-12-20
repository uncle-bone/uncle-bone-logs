import { Link } from "react-router-dom";

export function Footer() {
  return (
    <footer className="border-t bg-muted/30">
      <div className="container mx-auto px-4 py-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <img src="/ub-nav.svg" alt="Uncle Bone Logs" className="h-8 object-contain object-left" />
          <nav className="flex gap-4 text-sm text-muted-foreground">
            <Link to="/" className="hover:text-foreground transition-colors">
              Home
            </Link>
            <Link to="/recent" className="hover:text-foreground transition-colors">
              Recent
            </Link>
            <Link to="/upload" className="hover:text-foreground transition-colors">
              Upload a Log
            </Link>
            <a
              href="https://yopptitty-0i7s65.freebuff.site"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-foreground transition-colors"
            >
              Yopp
            </a>
          </nav>
        </div>
        <div className="text-xs text-muted-foreground sm:text-right">
          <p>
            © {new Date().getFullYear()} Uncle Bone Logs · Every feature is free. No ads and no paid tiers.
          </p>
          <p className="mt-1">Powered by Chronicle</p>
        </div>
      </div>
    </footer>
  );
}
