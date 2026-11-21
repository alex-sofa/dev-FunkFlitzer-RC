difference(){
    union(){
    //center bar
    translate([75,0,2/2])cube([170,45,2],center=true);
    translate([60,15,10/2])cube([140,15,10],center=true);
    translate([120,0,10/2])cube([50,15,10],center=true);
    //chassis side
    //translate([95,105/2,-15])cube([150,3,30],center=true);
    //translate([95,-105/2,-15])cube([150,3,30],center=true);
    
    //chassis front
    //translate([20,0,-15])cube([3,105,30],center=true);
    //translate([30,0,])rotate([0,50,0])cube([3,105,30],center=true);
    
    //phone holder
    translate([90,160/2,0])cylinder(h=90,d=15);
    translate([90,-160/2,0])cylinder(h=90,d=15);
    translate([90,0,20/2])cube([20,160,20],center=true);
    
    
    }
    union(){
    //holes
    translate([0,0,0])cylinder(h=100, d=8,center=true);
    translate([145,+15,0])cylinder(h=100, d=8,center=true);
    translate([145,-15,0])cylinder(h=100, d=8,center=true);
    
    //keep outs electronics
    translate([52,0,0])cube([18,20,50],center=true);
    //keep out left electronics 35-130, maximum center residue 15mm
    translate([95/2+35,-20-7.5,-4])cube([95,40,20],center=true);
    
    //global bottom keepout
    translate([90,0,-30])cube([100,100,50],center=true);
    //
    //The Phone (fix), based on Huawei Nova 5T dimensions
    translate([90,0,32+15])cube([12,160,75+10],center=true);
    }
}