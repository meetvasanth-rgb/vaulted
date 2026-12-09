package com.vaultlix.app;

import java.util.Locale;

/** Only metadata; file contents and contact cards are never interpreted here. */
final class ExternalShareTypes {
    static String mime(String resolved, String declared, String filename) {
        String type = valid(resolved) ? resolved.trim().toLowerCase(Locale.ROOT)
                : valid(declared) ? declared.trim().toLowerCase(Locale.ROOT) : "application/octet-stream";
        String name = filename == null ? "" : filename.toLowerCase(Locale.ROOT);
        if (name.endsWith(".vcf") || type.contains("vcard")) return "text/vcard";
        if ("application/octet-stream".equals(type)) {
            if (name.endsWith(".pdf")) return "application/pdf";
            if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
            if (name.endsWith(".png")) return "image/png";
        }
        return type;
    }
    private static boolean valid(String mime) {
        return mime != null && mime.trim().toLowerCase(Locale.ROOT).matches("[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+");
    }
    static String fallbackName(int index, String mime) {
        String type = mime(null, mime, "");
        String extension = type.equals("text/vcard") ? ".vcf" : type.equals("application/pdf") ? ".pdf"
                : type.equals("image/jpeg") ? ".jpg" : type.equals("image/png") ? ".png" : ".bin";
        return "Shared file " + (index + 1) + extension;
    }
}
