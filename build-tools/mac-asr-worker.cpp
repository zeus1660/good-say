// P0 local-only probe, linked against the same already-built native ASR library.
#include "transcribe.h"
#include "transcribe/parakeet.h"
#include <chrono>
#include <cmath>
#include <thread>
#include <algorithm>
#include <sstream>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <sys/resource.h>
static double seconds(std::chrono::steady_clock::time_point start) {
 return std::chrono::duration<double>(std::chrono::steady_clock::now()-start).count();
}
static std::string quote(const char* value) {
 std::string out="\"";
 for (const unsigned char c:std::string(value?value:"")) {
  if(c=='"'||c=='\\'){out+='\\';out+=c;} else if(c=='\n')out+="\\n";
  else if(c=='\r')out+="\\r"; else if(c=='\t')out+="\\t";
  else if(c<32){const char*h="0123456789abcdef";out+="\\u00";out+=h[c>>4];out+=h[c&15];}
  else out+=c;
 }
 return out+'"';
}
int main(int argc,char**argv) {
 if(argc<3 || argc>7){std::cerr<<"usage: mac-asr-worker model.gguf mono-16k-f32.pcm [language|auto] [metal|cpu] [right-context] [threads]\n";return 2;}
 if(transcribe_abi_struct_size(TRANSCRIBE_ABI_MODEL_LOAD_PARAMS)!=sizeof(transcribe_model_load_params)||
    transcribe_abi_struct_size(TRANSCRIBE_ABI_SESSION_PARAMS)!=sizeof(transcribe_session_params)||
    transcribe_abi_struct_size(TRANSCRIBE_ABI_RUN_PARAMS)!=sizeof(transcribe_run_params)){
  std::cerr<<"Header/library ABI mismatch\n";return 3;
 }
 std::ifstream input(argv[2],std::ios::binary|std::ios::ate);
 auto bytes=input.tellg();
 if(!input||bytes<=0||bytes>16000*4*120||bytes%4!=0){std::cerr<<"Invalid input PCM\n";return 4;}
 std::vector<float> pcm(static_cast<size_t>(bytes)/4);input.seekg(0);input.read(reinterpret_cast<char*>(pcm.data()),bytes);
 if(!input || std::any_of(pcm.begin(),pcm.end(),[](float value){return !std::isfinite(value);})){std::cerr<<"Invalid nonfinite/truncated PCM\n";return 4;}
 transcribe_log_set(nullptr,nullptr);
 if(transcribe_init_backends_default()!=TRANSCRIBE_OK)return 5;
 transcribe_model_load_params mp;transcribe_model_load_params_init(&mp);if(argc>=5 && std::string(argv[4])!="cpu" && std::string(argv[4])!="metal"){std::cerr<<"Invalid backend\n";return 2;}
 mp.backend=(argc>=5 && std::string(argv[4])=="cpu")?TRANSCRIBE_BACKEND_CPU:TRANSCRIBE_BACKEND_METAL;
 transcribe_model* model=nullptr;auto started=std::chrono::steady_clock::now();
 auto status=transcribe_model_load_file(argv[1],&mp,&model);
 if(status!=TRANSCRIBE_OK){std::cout<<"{\"kind\":\"error\",\"stage\":\"load\",\"status\":"<<status<<"}"<<std::endl;return 6;}
 transcribe_session_params sp;transcribe_session_params_init(&sp);int threads=2;
 if(argc==7){try{size_t n=0;threads=std::stoi(argv[6],&n);if(n!=std::string(argv[6]).size()||threads<1||threads>8)throw 1;}catch(...){transcribe_model_free(model);return 2;}}
 sp.n_threads=threads;sp.n_ctx=2048;
 transcribe_session* session=nullptr;status=transcribe_session_init(model,&sp,&session);
 if(status!=TRANSCRIBE_OK){transcribe_model_free(model);return 7;}
 std::cout<<"{\"kind\":\"ready\",\"load_seconds\":"<<seconds(started)<<",\"version\":"<<quote(transcribe_version())<<",\"backend\":"<<quote(transcribe_model_backend(model))<<",\"n_threads\":"<<threads<<",\"n_ctx\":2048}"<<std::endl;
 std::string command;
 while(std::getline(std::cin,command)){
  if(command=="exit")break;
  size_t batch_offset=0,batch_count=pcm.size();
  if(command.rfind("slice ",0)==0){
   std::istringstream arguments(command.substr(6));std::string extra;
   if(!(arguments>>batch_offset>>batch_count)||arguments>>extra||batch_count==0||batch_offset>=pcm.size()||batch_count>pcm.size()-batch_offset){
    std::cout<<"{\"kind\":\"error\",\"stage\":\"slice-bounds\"}"<<std::endl;continue;
   }
  }else if(command!="run" && command!="stream")continue;
  transcribe_run_params rp;transcribe_run_params_init(&rp);rp.language=(argc>=4 && std::string(argv[3])=="auto")?nullptr:(argc>=4?argv[3]:"zh");
  if(command=="stream"){
   if(transcribe_abi_struct_size(TRANSCRIBE_ABI_STREAM_PARAMS)!=sizeof(transcribe_stream_params)||
      transcribe_abi_struct_size(TRANSCRIBE_ABI_STREAM_TEXT)!=sizeof(transcribe_stream_text)){
    std::cout<<"{\"kind\":\"error\",\"stage\":\"stream-abi\"}"<<std::endl;continue;
   }
   transcribe_stream_params opts;transcribe_stream_params_init(&opts);
   transcribe_parakeet_stream_ext extension;transcribe_parakeet_stream_ext_init(&extension);
   if(argc>=6){
    try{size_t consumed=0;extension.att_context_right=std::stoi(argv[5],&consumed);if(consumed!=std::string(argv[5]).size()||extension.att_context_right < -1)throw 1;}
    catch(...){std::cout<<"{\"kind\":\"error\",\"stage\":\"right-context\"}"<<std::endl;continue;}
    if(extension.att_context_right>=0)opts.family=&extension.ext;
   }
   status=transcribe_stream_begin(session,&rp,&opts);started=std::chrono::steady_clock::now();
   size_t offset=0;
   auto emit=[&](const char* kind, double work, double lag){
    transcribe_stream_text snapshot;transcribe_stream_text_init(&snapshot);
    auto text_status=transcribe_stream_get_text(session,&snapshot);
    std::cout<<"{\"kind\":"<<quote(kind)<<",\"status\":"<<status<<",\"text_status\":"<<text_status
     <<",\"at_seconds\":"<<seconds(started)<<",\"input_seconds\":"<<offset/16000.0
     <<",\"compute_seconds\":"<<work<<",\"feed_lag_seconds\":"<<lag
     <<",\"committed\":"<<quote(snapshot.committed_text)<<",\"tentative\":"<<quote(snapshot.tentative_text)
     <<",\"text\":"<<quote(snapshot.full_text)<<"}"<<std::endl;
   };
   if(status!=TRANSCRIBE_OK){emit("error",0,0);continue;}
   while(offset<pcm.size()){
    size_t count=std::min<size_t>(8000,pcm.size()-offset);
    auto due=started+std::chrono::duration_cast<std::chrono::steady_clock::duration>(std::chrono::duration<double>((offset+count)/16000.0));
    std::this_thread::sleep_until(due);double lag=std::max(0.0,std::chrono::duration<double>(std::chrono::steady_clock::now()-due).count());
    auto compute_start=std::chrono::steady_clock::now();
    status=transcribe_stream_feed(session,pcm.data()+offset,static_cast<int>(count),nullptr);offset+=count;
    emit("stream-update",seconds(compute_start),lag);
    if(status!=TRANSCRIBE_OK)break;
   }
   if(status==TRANSCRIBE_OK){auto compute_start=std::chrono::steady_clock::now();status=transcribe_stream_finalize(session,nullptr);emit("stream-done",seconds(compute_start),0);}
   continue;
  }
  started=std::chrono::steady_clock::now();status=transcribe_run(session,pcm.data()+batch_offset,static_cast<int>(batch_count),&rp);
  rusage usage;getrusage(RUSAGE_SELF,&usage);
  std::cout<<"{\"kind\":\"result\",\"status\":"<<status<<",\"run_seconds\":"<<seconds(started)<<",\"peak_rss_bytes\":"<<usage.ru_maxrss<<",\"text\":"<<quote(transcribe_full_text(session))<<"}"<<std::endl;
 }
 transcribe_session_free(session);transcribe_model_free(model);return 0;
}
