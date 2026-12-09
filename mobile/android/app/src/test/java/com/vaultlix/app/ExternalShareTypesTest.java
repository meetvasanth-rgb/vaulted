package com.vaultlix.app;
import static org.junit.Assert.assertEquals;
import org.junit.Test;
public class ExternalShareTypesTest {
    @Test public void documentMimeIsNotReplacedWithAnImageType() {
        assertEquals("application/pdf", ExternalShareTypes.mime("application/pdf", "*/*", "001.pdf"));
        assertEquals("application/pdf", ExternalShareTypes.mime(null, "*/*", "001.PDF"));
        assertEquals("application/octet-stream", ExternalShareTypes.mime(null, "*/*", "unknown.dat"));
    }
    @Test public void contactProvidersUseACompatibleVCardMimeAndFileExtension() {
        assertEquals("text/vcard", ExternalShareTypes.mime("text/x-vcard", null, "Dinesh"));
        assertEquals("text/vcard", ExternalShareTypes.mime("application/octet-stream", null, "Dinesh.vcf"));
        assertEquals("Shared file 1.vcf", ExternalShareTypes.fallbackName(0, "text/x-vcard"));
    }
    @Test public void fallbackNamesDoNotLabelDocumentsAsJpegPhotos() {
        assertEquals("Shared file 2.pdf", ExternalShareTypes.fallbackName(1, "application/pdf"));
        assertEquals("Shared file 1.bin", ExternalShareTypes.fallbackName(0, "application/octet-stream"));
        assertEquals("image/jpeg", ExternalShareTypes.mime("IMAGE/JPEG", null, "image.jpg"));
    }
}
