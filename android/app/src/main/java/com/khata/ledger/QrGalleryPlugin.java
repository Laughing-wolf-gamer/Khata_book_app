package com.khata.ledger;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.IOException;
import java.io.OutputStream;

@CapacitorPlugin(name = "QrGallery", permissions = {
    @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
})
public class QrGalleryPlugin extends Plugin {
    @PluginMethod
    public void save(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "storagePermissionResult");
            return;
        }
        saveImage(call);
    }

    @PermissionCallback
    private void storagePermissionResult(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) saveImage(call);
        else call.reject("Allow storage access to save the QR code to your gallery.");
    }

    private void saveImage(PluginCall call) {
        String data = call.getString("data");
        if (data == null || data.isEmpty() || data.length() > 128_000 || !data.startsWith("iVBORw0KGgo")) {
            call.reject("The QR image is unavailable.");
            return;
        }

        ContentResolver resolver = getContext().getContentResolver();
        Uri image = null;
        ContentValues values = new ContentValues();
        values.put(MediaStore.Images.Media.DISPLAY_NAME, "PO-Agent-UPI-QR-" + System.currentTimeMillis() + ".png");
        values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/PO-Agent");
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
        }

        try {
            byte[] png = Base64.decode(data, Base64.DEFAULT);
            image = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (image == null) throw new IOException("MediaStore insert failed");
            try (OutputStream output = resolver.openOutputStream(image)) {
                if (output == null) throw new IOException("MediaStore output is unavailable");
                output.write(png);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues ready = new ContentValues();
                ready.put(MediaStore.Images.Media.IS_PENDING, 0);
                if (resolver.update(image, ready, null, null) == 0) throw new IOException("MediaStore publish failed");
            }
            call.resolve();
        } catch (IOException | RuntimeException error) {
            if (image != null) {
                try {
                    resolver.delete(image, null, null);
                } catch (RuntimeException cleanupError) {
                    error.addSuppressed(cleanupError);
                }
            }
            call.reject("Could not save the QR code to your gallery.", error);
        }
    }
}
