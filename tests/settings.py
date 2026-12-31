import os
from pathlib import Path
from secrets import token_urlsafe

SECRET_KEY = token_urlsafe()
ROOT_URLCONF = "urls"
INSTALLED_APPS = ["django.contrib.staticfiles", "django_live_progress", "exports"]
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
if "PGDATABASE" in os.environ:
    DATABASES = {"default": {"ENGINE": "django.db.backends.postgresql", "NAME": os.environ["PGDATABASE"]}}
TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [Path(__file__).parent / "templates"],
        "APP_DIRS": True,
    }
]
STATIC_URL = "/static/"
