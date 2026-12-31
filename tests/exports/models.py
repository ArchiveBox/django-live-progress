from django.db import models
from django.utils import timezone


class Export(models.Model):
    label = models.CharField(max_length=100)
    created_at = models.DateTimeField(default=timezone.now)
    modified_at = models.DateTimeField(auto_now=True)
    status = models.CharField(max_length=20, default="queued")


class Translation(models.Model):
    export = models.ForeignKey(Export, on_delete=models.CASCADE)
    language = models.CharField(max_length=20)
    status = models.CharField(max_length=20)
    modified_at = models.DateTimeField(auto_now=True)
    process_id = models.IntegerField(null=True)
    start_ts = models.DateTimeField(null=True)
    end_ts = models.DateTimeField(null=True)
    created_at = models.DateTimeField(default=timezone.now)
