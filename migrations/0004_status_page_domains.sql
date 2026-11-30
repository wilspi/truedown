-- A status page can also be served at the root of its own hostname, e.g. status.example.com.
ALTER TABLE status_pages ADD COLUMN domain TEXT;

CREATE UNIQUE INDEX status_pages_domain ON status_pages(domain) WHERE domain IS NOT NULL;
