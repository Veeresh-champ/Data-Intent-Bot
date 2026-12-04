"""Import the Kaggle e-commerce CSVs (customers, orders, order_items,
products, sales_cleaned) into MongoDB, one collection per file.

    python -m scripts.import_kaggle_ecommerce
"""

import csv
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.db import db  # noqa: E402  (uses MONGODB_URI / MONGODB_DB from .env)

ROOT = Path(__file__).resolve().parent.parent

# Sample files are not kept in the project. Point SAMPLE_DATA_DIR at the folder
# that holds them (default: the "queryable_datasets" folder on the Desktop).
import os  # noqa: E402
SAMPLE_DATA = Path(os.getenv("SAMPLE_DATA_DIR") or Path.home() / "OneDrive" / "Desktop" / "queryable_datasets")
data_folder = SAMPLE_DATA / "kaggle_ecommerce"


def convert_value(value):
    value = value.strip()

    if value == "":
        return None

    try:
        return int(value)
    except ValueError:
        pass

    try:
        return float(value)
    except ValueError:
        pass

    return value


for filename in os.listdir(data_folder):

    if not filename.endswith(".csv"):
        continue

    file_path = os.path.join(data_folder, filename)

    collection_name = filename.replace(".csv", "")

    print()
    print("importing:", filename)

    collection = db[collection_name]

    collection.delete_many({})

    documents = []

    with open(file_path, "r", encoding="utf-8-sig", newline="") as file:

        reader = csv.DictReader(file)

        for row in reader:

            document = {}

            for field, value in row.items():
                document[field] = convert_value(value)

            documents.append(document)

    if documents:
        collection.insert_many(documents)

    print("collection:", collection_name)
    print("documents inserted:", len(documents))


print()
print("kaggle data import completed")
print("collections:", db.list_collection_names())