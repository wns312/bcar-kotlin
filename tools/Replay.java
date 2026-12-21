import java.util.List;
import java.net.InetSocketAddress;
import com.sun.net.httpserver.HttpServer;
import jyk.bcar.config.WebClientConfig;
import java.nio.charset.Charset;
import jyk.bcar.automation.job.act.sources.CharSet;
import jyk.bcar.automation.job.act.sources.draft.*;
import jyk.bcar.domain.Car;
public class Replay {
 public static void main(String... args) throws Exception {
   final var html = "<html><head><meta charset='UTF-8'></head><body><table class='t_list mycar'><tbody><tr>"+
     "<td><span class='checkbox'><input value='11111111'></span>11가1111</td><td></td>"+
     "<td><a href='/detail/11111111'><strong>현대 테스트</strong><div class='txt_comment type3'>오토|검정|테스트단지|테스트상사|테스트(000)</div></a></td>"+
     "<td></td><td></td><td></td><td>3,500</td></tr></tbody></table></body></html>";
   var extractor=new DraftExtractor();
   var client = new WebClientConfig().webClient();
   for(String actual : List.of("EUC-KR","UTF-8")) {
     byte[] bytes=html.replace("UTF-8",actual).getBytes(Charset.forName(actual));
     var local = HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
     local.createContext("/", req -> {
       req.getResponseHeaders().set("Content-Type","text/html; charset="+actual);
       req.sendResponseHeaders(200,bytes.length);
       req.getResponseBody().write(bytes);
       req.close();
     });
     local.start();
     byte[] response;
     try {
       response = client.get().uri("http://127.0.0.1:"+local.getAddress().getPort()+"/")
           .retrieve().bodyToMono(byte[].class).block(java.time.Duration.ofSeconds(7));
     } finally {local.stop(0);}
     if(!java.util.Arrays.equals(response,bytes)) throw new IllegalStateException("altered");
     for (CharSet configured:List.of(CharSet.EUC_KR,CharSet.UTF_8)) {
       var input = new DraftExtractorRequest(response,configured,"https://example.com");
       var car=(Car)((List<?>)extractor.doAct(input,null)).get(0);
       System.out.printf("bytes=%s read_as=%s accepted=true plate_ok=%s title_ok=%s replacement=%s id_ok=%s%n",actual,configured,car.getCarNumber().equals("11가1111"),car.getTitle().equals("현대 테스트"),car.getCarNumber().contains("\uFFFD"),car.getDetailPageNum().equals("11111111"));
     }
   }
 }
}
