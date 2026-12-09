"""Offline SQLite checks. No Cloudflare API or remote database access."""
import json
from pathlib import Path
import sqlite3
import sys
import time

query = json.load(sys.stdin)["query"]
directory = Path(sys.argv[1])
migrations = sorted(directory.glob("*.sql"))
assert [int(p.name[:4]) for p in migrations] == list(range(1, 25)), "Expected exactly migrations 0001-0024"
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys=ON")
for path in migrations:
    db.executescript(path.read_text())
now = int(time.time() * 1000)
# Prepare and run the exact SQL against the real migrated schema, without fixtures.
assert db.execute(query, ("tz02_qa_synthetic_order", now)).fetchall() == []
db.close()

# Separate deliberately reduced model isolates the SELECT's visibility rules.
# This does not validate trusted-assessment creation or reproduce native D1.
db = sqlite3.connect(":memory:")
db.row_factory = sqlite3.Row
db.executescript("""
CREATE TABLE orders(id,status,route,from_place,to_place,trip_date,tariff,distance_km,duration_minutes,price_rub,created_at,updated_at,revision,driver_id);
CREATE TABLE order_assignments(id,order_id,driver_id,vehicle_id,state,revoked_at);
CREATE TABLE vehicles(id,driver_id,status,class,make,model,color,plate);
CREATE TABLE vehicle_current_trusted_assessments(vehicle_id,outcome,class,evidence_json);
CREATE TABLE document_resources(id,expires_at);
CREATE TABLE staff_accounts(id,role,status);
CREATE TABLE driver_profiles(staff_account_id,registration_status,identity_status);
CREATE TABLE vehicle_reverification_assignment_holds(assignment_id);
CREATE TABLE vehicle_photo_checks(vehicle_id,restriction_mode,result);
INSERT INTO orders VALUES('tz02_qa_synthetic_order','taken','QA','A','B','2099-01-01','comfort',10,20,1000,1,2,3,'driver');
INSERT INTO order_assignments VALUES('assignment','tz02_qa_synthetic_order','driver','vehicle','active',NULL);
INSERT INTO vehicles VALUES('vehicle','driver','approved','comfort','Test','Synthetic','black','QA0000');
INSERT INTO vehicle_current_trusted_assessments VALUES('vehicle','candidate','comfort','[{"documentId":"document"}]');
INSERT INTO document_resources VALUES('document',NULL);
INSERT INTO staff_accounts VALUES('driver','driver','active');
INSERT INTO driver_profiles VALUES('driver','approved','verified');
""")
db.commit()
cases = 0


def visibility(expected, statement=None, parameters=(), server_time=now):
    global cases
    db.execute("SAVEPOINT scenario")
    try:
        if statement:
            db.execute(statement, parameters)
        rows = db.execute(query, ("tz02_qa_synthetic_order", server_time)).fetchall()
        assert len(rows) == 1, "Order must remain visible"
        assert rows[0]["visible_assignment"] == expected, statement
        assert rows[0]["revision"] == 3
        if expected == 0:
            assert all(rows[0][key] is None for key in ["make", "model", "color", "plate"])
        cases += 1
    finally:
        db.execute("ROLLBACK TO scenario")
        db.execute("RELEASE scenario")


visibility(1)
visibility(1, "UPDATE orders SET status='in_progress'")
visibility(1, "UPDATE vehicles SET status='photo_check_required'")
for statement in [
    "UPDATE orders SET status='new'", "UPDATE orders SET status='done'",
    "UPDATE orders SET status='canceled'", "UPDATE orders SET driver_id='other'",
    "DELETE FROM order_assignments", "UPDATE order_assignments SET state='completed'",
    "UPDATE order_assignments SET revoked_at=1", "UPDATE vehicles SET driver_id='other'",
    "UPDATE vehicles SET status='suspended'", "DELETE FROM vehicle_current_trusted_assessments",
    "UPDATE vehicle_current_trusted_assessments SET outcome='manual_review'",
    "UPDATE vehicle_current_trusted_assessments SET class='business'",
    "UPDATE staff_accounts SET status='disabled'", "UPDATE staff_accounts SET role='admin'",
    "UPDATE driver_profiles SET registration_status='draft'",
    "UPDATE driver_profiles SET identity_status='pending'",
    "INSERT INTO vehicle_reverification_assignment_holds VALUES('assignment')",
    "INSERT INTO vehicle_photo_checks VALUES('vehicle','immediate','pending')"
]:
    visibility(0, statement)
for color in [None, "", "  ", "\u00a0", "black\n", "black\x00", "x" * 81]:
    visibility(0, "UPDATE vehicles SET color=?", (color,))
visibility(0, "UPDATE document_resources SET expires_at=?", (now - 1,))
visibility(0, "UPDATE document_resources SET expires_at=?", (now + 5000,), now + 10000)
visibility(1, "INSERT INTO vehicle_photo_checks VALUES('vehicle','immediate','passed')")
visibility(1, "INSERT INTO vehicle_photo_checks VALUES('vehicle','on_next_shift','pending')")
print(f"SQLITE_LOCAL_PASS: migrations 0001-0024 compatible; {cases} reduced-model visibility cases")
