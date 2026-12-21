import java.io.*;
import java.nio.charset.*;
import java.util.*;
class CheckEncoding {
    public static void main(String... args) throws IOException {
        var utf = StandardCharsets.UTF_8;
        var legacy = Charset.forName("EUC-KR");
        var reader = new BufferedReader(new InputStreamReader(System.in, utf));
        for (String line; (line=reader.readLine())!=null;) {
            byte[] bytes = Base64.getDecoder().decode(line);
            System.out.println(Base64.getEncoder().encodeToString(new String(bytes, legacy).getBytes(utf)));
        }
    }
}
