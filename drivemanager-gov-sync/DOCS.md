# DriveManager Gov Sync (Home Assistant Add-on)

Αυτόνομος συγχρονισμός Gov (`drivers-vehicles.services.gov.gr`) για το DriveManager, απευθείας στο Raspberry Pi 5 με Home Assistant OS.

## Ρύθμιση (Configuration)

- **supabase_url / supabase_anon_key**: Τα στοιχεία Supabase του DriveManager.
- **dm_email / dm_password**: Email και κωδικός της σχολής στο DriveManager.
- **school_user_id**: (Προαιρετικό) Συμπληρώνεται αυτόματα κατά τη σύνδεση.
- **gov_username / gov_password**: Κωδικοί Taxisnet της σχολής.
- **r2_***: (Προαιρετικό) Για αυτόματο ανέβασμα ΔΕΕ / μνημονίων στο Cloudflare R2.
- **schedule_***: Πόσες φορές την ημέρα, από ποια ώρα έως ποια, και ποιες ημέρες (`1`=Δευτέρα … `5`=Παρασκευή, `6`=Σάββατο, `0`=Κυριακή).
- **timezone**: `Europe/Athens` (default).
